/** The Oya worker owning a device renews its lease; another replica can take over after a restart. */
import { randomUUID } from 'node:crypto';
import { control } from '../../control/service.ts';
import { assistantListener, signalAssistantDevice, storageConfig } from '../../../platform/storage/index.ts';
import { unpack } from '../records.ts';
import { PRESENCE_MS } from '../constants.ts';
import { acquire, current } from './store.ts';
import { RECOVERY_MS } from '../constants.ts';
export { connect, disconnect, status, current } from './store.ts';
export { readPolicy, savePolicy, permits } from './policy.ts';
import { permits } from './policy.ts';
export { outbox } from './outbox.ts';

/** Reopen a lost PostgreSQL listener on the next existing recovery scan. */
let subscription: Promise<() => Promise<void>> | undefined;
/** Postgres replicas wake the owning device; standalone stores have an in-process owner. */
export function notifyDevice(id: string) {
  if (sockets.get(id)?.socket) return wakeDevice(id);
  broadcast(id);
}
/** Missed PostgreSQL events are recovered from durable rows. */
function broadcast(id: string) {
  const db = storageConfig();
  if (db.kind === 'postgres' && db.databaseUrl) void signalAssistantDevice(db.databaseUrl, id).catch(() => {});
}
/** Connection loss never prevents the underlying outbox from being drained. */
function listen() {
  const db = storageConfig();
  if (subscription || db.kind !== 'postgres' || !db.databaseUrl) return;
  const lost = () => {
    if (subscription === pending) subscription = undefined;
  };
  const pending = assistantListener(db.databaseUrl, received, lost);
  subscription = pending;
  void pending.catch(lost);
}
/** Local sockets, keyed by assistant and matched against their durable generation. */
const sockets = new Map();
let timer: ReturnType<typeof setInterval> | undefined;
let scanning = false;
/** Close a superseded socket after dropping its local ownership. */
function close(id) {
  const owned = sockets.get(id);
  sockets.delete(id);
  owned?.socket?.close();
}
/** Recover a durable device only after taking its exclusive renewable lease. */
async function reconcile(row) {
  if (sockets.get(row.id)?.generation !== row.generation) close(row.id);
  const owner = sockets.get(row.id) || { token: randomUUID(), generation: row.generation };
  const d = await acquire(row, owner.token);
  if (!d || !timer) return close(row.id);
  return resume(d, owner);
}
/** Flush immediately when an owned device is already ready. */
async function resume(d, owner) {
  owner.device = d;
  sockets.set(d.id, owner);
  if (!owner.socket) owner.socket = await openDevice(d, owner);
  if (!timer || sockets.get(d.id) !== owner) return owner.socket.close();
  if (d.state === 'ready') wakeDevice(d.id);
}
/** Ignore callbacks left behind by a replaced socket. */
async function openDevice(d, owner) {
  const adapter = await import('./socket.ts');
  return adapter.open(d, () => {
    if (sockets.get(d.id) === owner) sockets.delete(d.id);
  });
}
/** Consume a newly committed outbound without waiting for the lease-renewal scan. */
export function wakeDevice(id: string) {
  const owner = sockets.get(id);
  if (!owner?.socket) return;
  if (owner.sending) {
    owner.again = true;
    return;
  }
  drain(owner, id);
}
/** Only a matching local socket may indicate activity in this contact's chat. */
export function typing(turn) {
  if (!turn.address) return;
  const send = (mode) => {
    if (sockets.get(turn.assistant)?.socket) void presence(turn, mode).catch(() => {});
    else broadcast(mode + ':' + turn.id);
  };
  return composing(send);
}
/** Remote workers send only the opaque turn ID, never contact addresses. */
function received(signal: string) {
  const [mode, id] = signal.split(':');
  if (!id) return wakeDevice(signal);
  if (!sockets.size) return;
  void control()
    .store.get('assistant_turn', id)
    .then((row) => row && presence(row, mode))
    .catch(() => {});
}
/** Presence is advisory and fenced against unlinking, erasure and stale claims. */
async function presence(turn, mode) {
  const owner = sockets.get(turn.assistant);
  if (!turn.address || !owner?.socket || owner.generation !== turn.generation) return;
  const valid = await canSignal(owner, turn, mode);
  if (valid && sockets.get(turn.assistant) === owner)
    await owner.socket.presence(mode, unpack('wa-address', { ...turn, value: turn.address }));
}
/** Check durable ownership before emitting an advisory chat signal. */
function canSignal(owner, turn, mode) {
  return control().store.transact(async (tx) => {
    await tx.lock('assistant', turn.assistant);
    const device = await current(tx, owner.device);
    const row = await tx.get('assistant_turn', turn.id);
    if (!row || (mode !== 'paused' && row.state !== 'running')) return false;
    return permits(await tx.get('assistant', turn.assistant), device, row);
  });
}
/** Refresh WhatsApp's short-lived composing signal until work completes. */
function composing(send) {
  send('composing');
  const timer = setInterval(() => send('composing'), PRESENCE_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    send('paused');
  };
}
/** Renew leases even when a provider send is slow. */
function drain(owner, id) {
  owner.again = false;
  owner.sending = owner.socket
    .flush()
    .catch(() => console.error('[assistants] WhatsApp delivery interrupted'))
    .finally(() => {
      owner.sending = null;
      if (owner.again && sockets.get(id) === owner) wakeDevice(id);
    });
}
/** Expired or unlinked device sessions are closed on the next scan. */
async function scan() {
  listen();
  const rows = await control().store.list('assistant_device');
  const ids = new Set(rows.map((r) => r.id));
  for (const id of sockets.keys()) if (!ids.has(id)) close(id);
  for (const row of rows) await reconcile(row).catch(() => close(row.id));
}
/** Start the singleton scheduler only on an enabled server. */
export function startDevices() {
  if (timer) return;
  timer = setInterval(tick, RECOVERY_MS);
  timer.unref();
  tick();
}
/** Release network connections before process shutdown. */
export function stopDevices() {
  clearInterval(timer);
  void subscription?.then((close) => close()).catch(() => {});
  subscription = undefined;
  timer = undefined;
  for (const id of sockets.keys()) close(id);
}

/** Keep the reconciliation scans serialized. */
function tick() {
  if (scanning) return;
  scanning = true;
  void scan()
    .catch(() => console.error('[assistants] device reconciliation failed'))
    .finally(() => {
      scanning = false;
    });
}
