/** Assistant- and sender-bound calendar consent, fenced against unlink, disable and erasure. */
import { randomBytes } from 'node:crypto';
import { control } from '../../control/service.ts';
import { digest, view, missing, pack, unpack } from '../records.ts';
import { CALENDAR_PAIR_MS, LINK_BYTES, CALENDAR_GUESSES } from '../constants.ts';
import { calendarConfig, composio } from './provider.ts';
import { appIntent, privateApps, privateChannelHelp } from './apps.ts';
const INVITATION =
  'Anyone with access to this assistant’s WhatsApp account or linked devices can see the event title and time in this chat. Connect your calendar: ';
const UNVERIFIED = 'I couldn’t verify your WhatsApp identity for calendar access. Please try again in this chat.';
const PENDING =
  'Finish connecting with the link or confirmation code already sent. To start over, send /calendar disconnect, then ask again.';
const DISCONNECTED = 'Your calendar is disconnected from this assistant.';
const KIND = 'assistant_calendar';
const TICKET = 'assistant_calendar_ticket';
const REVOKE = 'assistant_calendar_revoke';
const secret = () => randomBytes(LINK_BYTES).toString('base64url');
const transact = (fn) => control().store.transact(fn);
/** No external operation is authorized by a shared memory thread or a model-supplied account ID. */
async function allowed(store, row) {
  const agent = await store.get('assistant', row.assistant);
  const device = await store.get('assistant_device', row.assistant);
  const project = await store.get('project', row.project);
  const live = project?.key && !project.deletedAt && device?.generation === row.generation;
  const enabled = agent?.project === row.project && view(agent).connections.includes(row.app || 'googlecalendar');
  return Boolean(live && row.generation && enabled);
}
/** Stage revocation before severing the local account. No external call runs inside a retried transaction. */
async function detach(tx, row) {
  if (row.account) await queueRevocation(tx, row.account);
  else if (row.state === 'starting' && row.user) queueOrphan(tx, row);
  if (row.ticket) await tx.delete(TICKET, row.ticket);
  if (row.callback) await tx.delete(TICKET, row.callback);
  await tx.delete(KIND, row.id);
}
/** Recover an interrupted provider link using its toolkit and unique attempt identity. */
function queueOrphan(tx, row) {
  const retry = { orphan: true, after: Date.now() + CALENDAR_PAIR_MS };
  tx.put(REVOKE, row.user, { id: row.user, app: row.app || 'googlecalendar', ...retry });
}
/** Keep only the opaque provider account reference until remote revocation completes. */
async function queueRevocation(tx, account) {
  if (await tx.get(REVOKE, account)) return;
  tx.put(REVOKE, account, { id: account });
}
/** Clear all matching accounts as part of disabling a definition, unlinking a device, or forgetting a contact. */
export async function clearCalendars(tx, project, assistant, ids?, removed?) {
  for (const row of await tx.list(KIND, { project }))
    if (
      (!assistant || row.assistant === assistant) &&
      (!ids || ids.has(row.contactThread || row.id)) &&
      (!removed || removed.includes(row.app || 'googlecalendar'))
    )
      await detach(tx, row);
}
/** The owner named by the incoming gateway receives the only local pairing link. */
async function invite(turn, origin, previous) {
  const token = secret(),
    ticket = digest(token);
  const { project, assistant, generation, calendarIdentity: id, identity: contactThread } = turn;
  const owner = { id, project, assistant, generation, contactThread, app: turn.app || 'googlecalendar' };
  const attempt = { user: digest(id, ticket), ticket, state: 'invited', until: Date.now() + CALENDAR_PAIR_MS };
  const row = { ...owner, ...attempt, pending: pack('connection-request', owner, turn.resource || '') };
  await transact((tx) => saveInvite(tx, row, turn.id, previous));
  return invitationFor(row.app) + origin + '/api/assistants/calendar/connect/' + token;
}
/** Describe the private account this invitation authorizes. */
const invitationFor = (app) => (privateApps[app] ? 'Connect your ' + privateApps[app].name + ' account: ' : INVITATION);
/** Fence a new grant against concurrent forget, unlink, and definition changes. */
async function saveInvite(tx, row, turnId, previous) {
  await tx.lock('assistant', row.assistant);
  if (!(await allowed(tx, row)) || (await tx.get('assistant_turn', turnId))?.state !== 'running') throw missing();
  const old = await tx.get(KIND, row.id);
  if (old?.user !== previous?.user || old?.state !== previous?.state) throw missing();
  if (old) await detach(tx, old);
  tx.put(KIND, row.id, row);
  tx.put(TICKET, row.ticket, { id: row.ticket, owner: row.id, project: row.project });
}
/** Token type, expiry and live configuration are rechecked on each stage, including after provider calls. */
async function ticketRow(store, token, field, state) {
  const hash = digest(token);
  const ticket = await store.get(TICKET, hash);
  const row = ticket && (await store.get(KIND, ticket.owner));
  if (!row || row[field] !== hash || row.state !== state || row.until <= Date.now() || !(await allowed(store, row)))
    throw missing();
  return row;
}
/** The consent screen may show the name before any account is created. */
export async function consentDetails(token) {
  const row = await ticketRow(control().store, token, 'ticket', 'invited');
  return { name: view(await control().store.get('assistant', row.assistant)).name, app: row.app || 'googlecalendar' };
}
/** Preserve the original Calendar consent lookup. */
export const consentName = async (token) => (await consentDetails(token)).name;
/** One browser can start a grant once. The callback uses a different, unguessable token. */
export async function begin(token, provider = composio) {
  const back = secret();
  const row = await transact(async (tx) => {
    const row = await ticketRow(tx, token, 'ticket', 'invited');
    return tx.put(KIND, row.id, { ...row, state: 'starting', callback: digest(back) });
  });
  return finishLink(row, token, back, provider);
}
/** Save the Composio account before its authorization link is shown to the contact. */
async function finishLink(row, token, back, provider) {
  const callback = calendarConfig(row.app).origin + '/api/assistants/calendar/return/' + back;
  const linked = await provider.link(row.user, callback, row.app);
  return transact((tx) => rememberAccount(tx, row, token, linked));
}
/** A consent that disappeared during link creation still queues remote cleanup. */
async function rememberAccount(tx, row, token, linked) {
  const live = await ticketRow(tx, token, 'ticket', 'starting').catch(() => null);
  if (!live) {
    await queueRevocation(tx, linked.account);
    return null;
  }
  tx.put(TICKET, row.callback, { id: row.callback, owner: row.id, project: row.project });
  tx.put(KIND, row.id, { ...live, state: 'oauth', account: linked.account });
  return linked.url;
}
/** Show the proof only to the browser completing OAuth; the official account is independently verified. */
export async function confirmationDetails(token, provider = composio) {
  const row = await ticketRow(control().store, token, 'callback', 'oauth');
  if (!(await provider.active(row))) throw missing();
  const code = secret();
  await transact((tx) => issueProof(tx, token, row, code));
  return { code, app: row.app || 'googlecalendar' };
}
/** Legacy Calendar consumers receive the original proof string. */
export const confirmation = async (token, provider = composio) => (await confirmationDetails(token, provider)).code;
/** Consume the callback capability once, storing a hash of the proof sent to the browser. */
async function issueProof(tx, token, row, code) {
  const current = await ticketRow(tx, token, 'callback', 'oauth');
  tx.put(KIND, row.id, { ...current, state: 'confirm', proof: digest(code), attempts: 0 });
  await tx.delete(TICKET, row.callback);
}
/** Mark an account active only after the proof matches the original identity. */
async function activate(tx, turn, code) {
  const row = await tx.get(KIND, turn.calendarIdentity);
  if (!row || row.state !== 'confirm' || row.until <= Date.now() || !(await allowed(tx, row)))
    return turn.app ? 'This connection code is invalid or expired.' : 'This calendar code is invalid or expired.';
  if (row.proof !== digest(code)) return wrongCode(tx, row);
  await tx.delete(TICKET, row.ticket);
  persistGrant(tx, row);
  if (turn.app) return { resource: row.pending ? unpack('connection-request', { ...row, value: row.pending }) : '' };
  return 'Calendar connected. Ask me about your next meeting.';
}
/** Strip invitation secrets and the sealed pending request as soon as the grant activates. */
function persistGrant(tx, row) {
  const { id, assistant, project, generation, account, user, contactThread } = row;
  const grant = { id, assistant, project, generation, account, user, contactThread };
  tx.put(KIND, id, { ...grant, app: row.app || 'googlecalendar', state: 'active' });
}
/** Repeated wrong confirmation attempts close the authorization. */
async function wrongCode(tx, row) {
  if (row.attempts + 1 >= CALENDAR_GUESSES) await detach(tx, row);
  else tx.put(KIND, row.id, { ...row, attempts: row.attempts + 1 });
  return row.app && row.app !== 'googlecalendar'
    ? 'This connection code is invalid or expired.'
    : 'This calendar code is invalid or expired.';
}
/** Recheck current consent before publishing a private event or submitting its WhatsApp delivery. */
export async function mayRead(store, fence) {
  const row = await store.get(KIND, fence.identity);
  return row?.state === 'active' && row.account === fence.account && !!(await allowed(store, row));
}
/** Calendar commands are handled outside the model and never enter linked conversation memory. */
export async function calendarReply(turn, text, provider = composio) {
  const info = appIntent(text);
  if (info) return connectedReply(scoped(turn, info), info, text, provider);
  return legacyReply(turn, text, provider);
}
/** Preserve the Calendar command and consent path. */
async function legacyReply(turn, text, provider) {
  const action = legacyIntent(text);
  if (!action) return null;
  if (turn.channel !== 'whatsapp') return { reply: privateChannelHelp };
  if (action === 'usage') return { reply: 'To check your next event, send /calendar.' };
  if (action === 'disconnect' || action === 'confirm')
    return { reply: await transact((tx) => calendarCommand(tx, turn, text)) };
  return turn.calendarIdentity ? requestCalendar(turn, provider) : { reply: UNVERIFIED };
}
/** Derive app ownership from the verified sender and preserve existing Calendar grant identifiers. */
function scoped(turn, info) {
  return {
    ...turn,
    app: info.app,
    resource: info.resource,
    calendarIdentity: turn.calendarIdentity && digest(turn.calendarIdentity, info.app),
  };
}
/** Resume the original sealed resource lookup only after a successful confirmation from its owner. */
async function connectedReply(turn, info, text, provider) {
  if (turn.channel !== 'whatsapp') return { reply: privateChannelHelp };
  if (info.kind === 'usage') return { reply: 'To use this connection, send ' + privateApps[info.app].hint + '.' };
  if (!turn.calendarIdentity) return { reply: 'I couldn’t verify your WhatsApp identity for this connection.' };
  if (info.kind === 'confirm') return resumeRead(turn, text, provider);
  if (info.kind === 'disconnect') return { reply: await transact((tx) => commandFor(tx, turn, text)) };
  return appRead(turn, provider);
}
/** Successful confirmation grants access only to the sealed original request. */
async function resumeRead(turn, text, provider) {
  const result = await transact((tx) => commandFor(tx, turn, text));
  return typeof result === 'string' ? { reply: result } : appRead({ ...turn, resource: result.resource }, provider);
}
/** Missing identifiers are corrected in the originating chat without invoking a provider. */
function appRead(turn, provider) {
  const app = privateApps[turn.app];
  if (app.pattern && !turn.resource) return { reply: 'Send ' + app.hint + ' with the resource you want to read.' };
  return requestCalendar(turn, provider);
}
/** Distinguish a disabled assistant or installation from an unconnected contact. */
async function requestCalendar(turn, provider) {
  const store = control().store;
  if (!(await allowed(store, { ...turn, id: turn.identity })))
    return { reply: (privateApps[turn.app]?.name || 'Calendar') + ' access is disabled for this assistant.' };
  const config = calendarConfig(turn.app);
  const name = privateApps[turn.app]?.name || 'Calendar';
  if (!config) return { reply: name + ' connections haven’t been set up on this server yet.' };
  return calendarRead(turn, config.origin, provider);
}
/** Match personal calendar intent separately from public browsing; proof commands always bypass the LLM. */
export function calendarIntent(text) {
  return appIntent(text)?.kind ?? legacyIntent(text);
}
/** Recognize existing Calendar phrases and proof commands. */
function legacyIntent(text) {
  if (/^\/calendar\s+confirm\b/i.test(text.trim())) return 'confirm';
  if (/^(?:\/calendar disconnect|disconnect (?:my )?(?:google )?calendar)[.!]?$/i.test(text.trim()))
    return 'disconnect';
  if (!/\b(?:my (?:next|upcoming) (?:event|meeting|appointment)|my (?:google )?calendar)\b|^\/calendar\b/i.test(text))
    return null;
  return affirmativeCalendar.test(text.trim()) ? 'read' : 'usage';
}
const affirmativeCalendar =
  /^(?:\/calendar|(?:please )?(?:(?:connect|check|show) my (?:google )?calendar|(?:(?:when is|when[’']s|what is|what[’']s|show|check) )?my (?:next|upcoming) (?:event|meeting|appointment)(?: on my calendar)?))[?.!]?$/i;
/** A temporary outage preserves the account; revoked or expired accounts receive a fresh invitation. */
async function calendarRead(turn, origin, provider) {
  return readOrConnect(turn, origin, provider).catch(() => ({
    reply: 'I couldn’t reach your ' + (privateApps[turn.app]?.name || 'calendar') + '. Try again in a moment.',
  }));
}
/** A successful read is fenced both here and when persisting and delivering the reply. */
async function readOrConnect(turn, origin, provider) {
  const row = await control().store.get(KIND, turn.calendarIdentity);
  if (row && row.state !== 'active' && row.until > Date.now()) return pendingReply(turn.app);
  if (row?.state === 'active' && (await provider.active(row))) {
    const result = await readActive(row, provider, turn.resource);
    if (result) return result;
  }
  return { reply: await invite(turn, origin, row) };
}
/** A pending consent can be resumed or independently discarded for its own app. */
function pendingReply(app) {
  return {
    reply: app ? 'Finish connecting with your link or code. To start again, send /' + app + ' disconnect.' : PENDING,
  };
}
/** An upstream unauthorized response requires fresh consent; transient errors preserve the account. */
async function readActive(row, provider, resource = '') {
  const fence = { identity: row.id, account: row.account };
  if (!(await mayRead(control().store, fence))) throw missing();
  const reply = await provider.next(row, resource);
  return reply === null ? null : { reply, fence };
}
/** Revoke or confirm as soon as the authenticated message commits, before any queued lookup can publish. */
export async function calendarCommand(tx, turn, text) {
  const info = appIntent(text);
  if (info) {
    if (info.kind === 'confirm' && turn.channel === 'whatsapp') return null;
    turn = scoped(turn, info);
  }
  return commandFor(tx, turn, text);
}
/** Process a control request only within its selected app grant. */
async function commandFor(tx, turn, text) {
  const action = calendarIntent(text);
  if (action !== 'disconnect' && action !== 'confirm') return null;
  if (turn.channel !== 'whatsapp') return 'Send this command in the WhatsApp chat where you requested the calendar.';
  if (!turn.calendarIdentity) return UNVERIFIED;
  if (action === 'confirm') return activate(tx, turn, text.trim().split(/\s+/).at(-1));
  const row = await tx.get(KIND, turn.calendarIdentity);
  if (row) await detach(tx, row);
  return turn.app ? privateApps[turn.app].name + ' disconnected.' : DISCONNECTED;
}
/** Contacts retain the ability to withdraw existing consent when ordinary messaging quotas are exhausted. */
export async function revokeExisting(tx, turn, text) {
  const info = appIntent(text);
  if (info) turn = scoped(turn, info);
  if (turn.channel !== 'whatsapp' || !turn.calendarIdentity || calendarIntent(text) !== 'disconnect') return null;
  const row = await tx.get(KIND, turn.calendarIdentity);
  if (!row) return null;
  await detach(tx, row);
  return turn.app ? privateApps[turn.app].name + ' disconnected.' : DISCONNECTED;
}
/** Recover pending authorizations and retry remote revocation without blocking the inbox. */
export async function recoverCalendars(provider = composio) {
  const pending = await control().store.list(KIND, { states: ['invited', 'starting', 'oauth', 'confirm'] });
  for (const row of pending) if (row.until <= Date.now()) await expire(row.id);
  if (!process.env.COMPOSIO_API_KEY) return;
  for (const row of await control().store.list(REVOKE)) await revokeDue(row, provider);
}
/** Examine the current row to avoid revoking a grant completed while the scan was running. */
async function expire(id) {
  await transact(async (tx) => {
    const row = await tx.get(KIND, id);
    if (row && row.state !== 'active' && row.until <= Date.now()) await detach(tx, row);
  });
}
/** Failed remote revocations remain durable for the next worker scan. */
async function revokeDue(row, provider) {
  if (row.after && row.after > Date.now()) return;
  try {
    if (row.orphan) await provider.revokeUser(row.id, row.app);
    else await provider.revoke(row.id);
    await transact((tx) => tx.delete(REVOKE, row.id));
  } catch {
    /* The durable job retries a transient outage on the next recovery scan. */
  }
}
