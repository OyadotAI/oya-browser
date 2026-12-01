/** Read a public page through an isolated, governed Oya browser owned only by this turn. */
import { profileSettings } from './profiles.ts';
import { view } from './records.ts';
import { publicPersonaId } from '../personas/index.ts';
import { bookProvision } from '../browsers/lifecycle/provision.ts';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { container } from '../../app/container.ts';
import { assertSafeTarget, isPrivateAddress } from '../../platform/net-guard.ts';
import { QUOTAS } from '../../platform/limits.ts';
import { Status } from '../../platform/http-status.ts';
import { control, terminal } from '../control/service.ts';
import { createManaged, managedConfigured } from '../control/managed.ts';
import { isUnclaimedAgentKey } from '../auth/service.ts';
import { analysisText } from '../agent/element-index.ts';
import { ROUTINE_SELF_URL } from '../routines/constants.ts';
import { LOOKUP_MS, PAGE_CHARS, READY_POLL_MS, SEARCH_LINKS } from './constants.ts';
import { admitLookup } from './lookup-admission.ts';

/** Reject credentials and private destinations before provisioning, then enforce the same boundary at managed egress. */
export async function destination(input) {
  const url = input.url ? new URL(input.url) : new URL('https://search.yahoo.com/search');
  if (!input.url) url.searchParams.set('p', String(input.query || '').slice(0, PAGE_CHARS));
  if (url.username || url.password || url.port || (!input.url && !input.query)) throw Error('Invalid public address');
  const { addresses } = await assertSafeTarget(url.href, { protocols: ['https:', 'http:'], label: 'Assistant lookup' });
  if (!addresses.length || addresses.some(isPrivateAddress)) throw Error('Private address');
  return url;
}
/** Pin the browser to the user's project and a fresh profile with no credentials or shared cookies. */
async function allocate(key, turn) {
  if (!managedConfigured() || (await isUnclaimedAgentKey(key))) throw Error('Browser unavailable');
  await container.billing.entitlements.admitCloud(key, 1);
  const id = randomUUID();
  const persona = publicPersonaId(id);
  return remember(turn, id, persona, await profileSettings(key, turn.browserProfileId));
}
/** Identify the temporary profile and session to dispose after this turn. */
const lookupRow = (turn, id, persona) => ({
  id,
  persona,
  turn: turn.id,
  project: turn.project,
  assistant: turn.assistant,
  until: Date.now() + LOOKUP_MS,
});
/** Keep ownership durable before reserving a browser. */
async function remember(turn, id, persona, settings) {
  const row = { ...lookupRow(turn, id, persona), settings };
  await control().store.transact((tx) => tx.put('assistant_lookup', id, row));
  return row;
}
/** Admit under project quotas and policy, recording the cleanup descriptor before container creation. */
async function launch(key, row, host) {
  const options = reservation(row, host);
  const s = await control().reserve(key, options);
  await control().assertProvisioning(key, row.id);
  const made = await createManaged(spec(key, row, s.policies));
  bookProvision(key, 1, [made], []);
  await control().complete(key, row.id, Status.CREATED, { id: row.id, status: 'starting' });
}
/** Bind each reservation to its original host and account limits. */
function reservation(row, host) {
  const provider = 'oya-selfhosted';
  const request = { provider, governed: true, policy: { allowedHosts: [host], redactRecording: true } };
  const limits = { maxConcurrent: QUOTAS.browsers, hourlyLimit: QUOTAS.sandboxesPerHour };
  return { id: row.id, persona: row.persona, provider, managed: true, meterCloud: true, request, ...limits };
}
/** The fleet receives the exact admitted session and its effective policies. */
const spec = (apiKey, row, policies) => ({
  apiKey,
  browserId: row.id,
  persona: row.persona,
  name: 'Assistant web lookup',
  policies,
});
/** Confirm the turn and its device generation still own a live lookup. */
async function live(row) {
  if (Date.now() >= row.until) throw Error('Browser lookup timed out');
  const turn = await control().store.get('assistant_turn', row.turn);
  if (turn?.state !== 'running') throw Error('Turn ended');
  const agent = await control().store.get('assistant', turn.assistant);
  if (!agent || !view(agent).plugins.includes('public-web')) throw Error('Public browsing disabled');
  await checkDevice(turn);
}
/** Fence public reads against replacing the WhatsApp device. */
async function checkDevice(turn) {
  if (
    turn.generation &&
    (await control().store.get('assistant_device', turn.assistant))?.generation !== turn.generation
  )
    throw Error('Device unlinked');
}
/** The server's authenticated native command route retains ownership and governance across replicas. */
async function command(key, row, action, params) {
  await live(row);
  const res = await invoke(key, row, action, params);
  const result = await res.json();
  if (!res.ok || !result.ok) throw Error('Oya could not read the page');
  return result.data;
}
/** Dispatch only to the API server configured by the deployer. */
function invoke(key, row, action, params) {
  return fetch(ROUTINE_SELF_URL + '/api/browsers/' + row.id + '/command', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(Math.max(1, row.until - Date.now())),
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ action, params }),
  });
}
/** A governed browser may finish enrolling after its container starts. */
async function connected(key, row) {
  for (;;) {
    await live(row);
    const s = await control().session(key, row.id);
    if (s.state === 'ready') return;
    if (terminal.has(s.state) || s.state === 'cleanup_pending') throw Error('Browser stopped');
    await pause(READY_POLL_MS);
  }
}
/** Return only rendered text and the URL actually observed by Oya. */
async function read(key, row, url) {
  await connected(key, row);
  await command(key, row, 'navigate', { url: url.href });
  return rendered(key, row, url);
}
/** Wait for the requested host's document instead of returning a previous page. */
async function rendered(key, row, url) {
  for (;;) {
    const data = await command(key, row, 'analyze', { format: 'markdown' });
    if (data?.url && new URL(data.url).hostname === url.hostname && (data.markdown?.trim() || data.blocks?.length)) {
      return { url: data.url, text: analysisText(data).slice(0, PAGE_CHARS), links: sourceLinks(data) };
    }
    await pause(READY_POLL_MS);
  }
}
/** Stop the session even on read failure, and leave a durable cleanup record while the profile is occupied. */
async function retire(key, row) {
  const session = await control().store.get('session', row.id);
  if (session && !terminal.has(session.state) && session.state !== 'cleanup_pending')
    await control().cancel(key, row.id);
  if (session && !terminal.has(session.state)) return;

  await control().store.transact((tx) => tx.delete('assistant_lookup', row.id));
}
/** Clean up abandoned resources after a worker restart as well as normal completion. */
export async function recoverLookups() {
  for (const row of await control().store.list('assistant_lookup')) {
    if (await stillLive(row)) continue;
    const project = await control().store.get('project', row.project);
    if (project?.key)
      await Promise.resolve()
        .then(() => retire(control().projectKey(project), row))
        .catch(() => {});
  }
}
/** Expired and erased turns no longer own browser resources. */
const stillLive = (row) =>
  live(row).then(
    () => true,
    () => false,
  );
/** No browser starts unless the assistant actually requests a lookup. */
export async function lookup(key, turn, input) {
  const url = await destination(input);
  await admitLookup(control().store, turn);
  const row = await allocate(key, turn);
  return visit(key, row, url).finally(() => retire(key, row).catch(() => {}));
}
/** Only an active turn can provision its temporary browser. */
async function visit(key, row, url) {
  await live(row);
  await launch(key, row, url.hostname);
  return read(key, row, url);
}

/** Offer only URLs that were actually present in the public search document. */
function sourceLinks(data) {
  return (data.elements || [])
    .filter((e) => typeof e.href === 'string')
    .map((e) => sourceLink(e.href, e.text || e.label || '', data.url))
    .filter(Boolean)
    .slice(0, SEARCH_LINKS);
}
/** Recover Yahoo's encoded destination when available and skip search navigation controls. */
function sourceLink(href, title, base) {
  try {
    let url = new URL(href, base);
    const target = url.hostname === 'r.search.yahoo.com' && url.pathname.match(/\/RU=([^/]+)/)?.[1];
    if (target) url = new URL(decodeURIComponent(target));
    return sourceAllowed(url) ? { url: url.href, title: String(title).slice(0, PAGE_CHARS) } : null;
  } catch {
    return null;
  }
}

/** Public result links can use HTTP or HTTPS without embedded credentials. */
function sourceAllowed(url: URL) {
  return (
    ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hostname.endsWith('.yahoo.com')
  );
}
