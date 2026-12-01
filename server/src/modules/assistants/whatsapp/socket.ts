/** One browserless WhatsApp Web connection for incoming direct conversations. */
import makeWASocket, { DisconnectReason, Browsers, normalizeMessageContent, fetchLatestWaWebVersion } from 'baileys';
import { senderPhone } from './policy.ts';
import { authentication } from './auth.ts';
import { update, qrState, register, revoke } from './store.ts';
import { MS_PER_SECOND } from '../../../platform/constants.ts';
import { WA_VERSION_TIMEOUT_MS } from '../constants.ts';
import { calendarIntent } from '../calendar/store.ts';
import { submit } from '../inbox.ts';
import { wakeDevice } from './index.ts';
import { acknowledge, flush } from './outbox.ts';

/** Only new direct contact text enters a conversation. */
export async function incoming(d, event) {
  if (!['append', 'notify'].includes(event.type)) return;
  for (const msg of event.messages) {
    if (event.type === 'append' && !(Number(msg.messageTimestamp) * MS_PER_SECOND >= d.startedAt)) continue;
    await receiveDirect(d, msg).catch(() => console.error('[assistants] WhatsApp message could not be queued'));
  }
}
/** Exclude groups, broadcasts and outbound echoes before unwrapping message content. */
async function receiveDirect(d, msg) {
  const address = msg.key.remoteJid;
  const alt = msg.key.remoteJidAlt;
  const contact = address?.endsWith('@lid') && /^\d+@s\.whatsapp\.net$/.test(alt) ? alt : address;
  if (msg.key.fromMe || !address || !/^\d+(?::\d+)?@(s\.whatsapp\.net|lid)$/.test(address) || !msg.key.id) return;
  const content = normalizeMessageContent(msg.message);
  const text = content?.conversation || content?.extendedTextMessage?.text;
  if (text) await submitDirect(d, msg.key, contact, text);
}
/** Private replies go directly to the stable WhatsApp identifier authenticated on this message. */
function submitDirect(d, key, contact, text) {
  const lid = [key.remoteJid, key.remoteJidAlt].find((jid) => /^\d+(?::\d+)?@lid$/.test(jid));
  const senderLid = lid?.replace(/:\d+@/, '@');
  const address = (calendarIntent(text) && senderLid) || key.remoteJid;
  return submit(d.project, d.id, 'whatsapp', { contact, address, messageId: key.id, text }, undefined, {
    ...d,
    senderLid,
    phone: senderPhone(key.remoteJid) || (senderLid && senderPhone(key.remoteJidAlt)),
  });
}
/** Reflect pairing, readiness and disconnect without exposing protocol errors or identifiers. */
async function changed(d, event, onClose) {
  if (event.qr) await update(d, (row) => qrState(row, event.qr));
  if (event.isNewLogin) await register(d, 'connecting');
  if (event.connection === 'open') await register(d, 'ready');
  if (event.connection !== 'close') return;
  const revoked = event.lastDisconnect?.error?.output?.statusCode === DisconnectReason.loggedOut;
  await closed(d, revoked).finally(onClose);
}
/** Persist disconnect reason without exposing credentials. */
function closed(d, revoked) {
  return revoked ? revoke(d) : update(d, () => ({ state: 'connecting', qr: null, until: 0 }));
}
/** Authentication state stays in the Oya database; disable history sync and presence announcements. */
export async function open(d, onClose) {
  const auth = await authentication(d);
  const socket = makeWASocket(config(auth.state, await waVersion()));
  const state = { ready: false };
  wire(d, socket, auth, onClose, state);
  return channel(d, socket, state);
}
/** Outbound operations run only after this socket is ready. */
function channel(d, socket, state) {
  return {
    close: () => socket.end(undefined),
    presence: (mode, jid) => (state.ready ? socket.sendPresenceUpdate(mode, jid) : Promise.resolve()),
    flush: () => (state.ready ? flush(d, socket) : Promise.resolve()),
  };
}
/**
 * WhatsApp refuses a client version it has retired (405 before any QR), and the version bundled in
 * Baileys goes stale between its releases, so ask WhatsApp Web for the current one. The lookup
 * never throws: on failure it answers with the bundled version.
 */
// ponytail: one lookup per socket open, up to the timeout each, and scan() opens devices serially;
// with many devices reconnecting while WhatsApp Web is slow, memoize the version per process (~1h TTL).
export async function waVersion() {
  const { version } = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(WA_VERSION_TIMEOUT_MS) });
  return version;
}
/** Disable history ingestion and online presence. */
const config = (state, version) => ({
  auth: state,
  version,
  browser: Browsers.ubuntu('Chrome'),
  markOnlineOnConnect: false,
  syncFullHistory: false,
  shouldSyncHistoryMessage: () => false,
  logger: silent,
});
/** Bind device events to their durable session. */
function wire(d, socket, auth, onClose, state) {
  const stop = () => socket.end(undefined);
  const enqueue = serial(stop);
  socket.ev.on('connection.update', (event) => enqueue(() => transition(d, event, onClose, state)));
  socket.ev.on('creds.update', () => enqueue(auth.save));
  wireMessages(socket, d);
}
/** Route receipts independently of inbound messages. */
function wireMessages(socket, d) {
  socket.ev.on('messages.update', (events) =>
    acknowledge(d, events).catch(() => console.error('[assistants] WhatsApp receipt unavailable')),
  );
  socket.ev.on('messages.upsert', (event) =>
    incoming(d, event).catch(() => console.error('[assistants] WhatsApp inbox unavailable')),
  );
}
/** Protocol logs can contain key material and contact identifiers. */
const discard = () => {};
const silent = {
  level: 'silent',
  child: () => silent,
  trace: discard,
  debug: discard,
  info: discard,
  warn: discard,
  error: discard,
};

/** Persist credentials before processing the following restart event. */
function serial(stop) {
  let pending = Promise.resolve();
  return (task) => {
    pending = pending.then(task).catch(stop);
  };
}

/** Drain only after this specific socket is online. */
async function transition(d, event, onClose, state) {
  await changed(d, event, onClose);
  if (event.connection) state.ready = event.connection === 'open';
  if (state.ready && event.connection === 'open') wakeDevice(d.id);
}
