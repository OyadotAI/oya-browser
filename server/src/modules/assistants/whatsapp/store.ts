/** Durable WhatsApp device ownership. A generation fences work from an unlinked socket. */
import { readiness } from './observers.ts';
import { randomUUID } from 'node:crypto';
import { control } from '../../control/service.ts';
import { clearCalendars } from '../calendar/store.ts';
import { owned, pack, unpack, missing } from '../records.ts';
import { WA_LEASE_MS, WA_PAIR_MS } from '../constants.ts';

/** Only a live owner may use its socket or persist protocol keys. */
export async function current(tx, device) {
  await tx.lock('assistant_device', device.id);
  const row = await tx.get('assistant_device', device.id);
  if (!row || row.token !== device.token || row.until <= Date.now() || row.generation !== device.generation)
    throw missing();
  const p = await tx.get('project', row.project);
  if (!p?.key || p.deletedAt) throw missing();
  return row;
}
/** Public pairing state, including the short-lived QR only for an administrator. */
export const status = (row, canPair = true) => ({
  state: row && !row.registered && row.pairUntil <= Date.now() ? 'disconnected' : row?.state || 'disconnected',
  qr: canPair && row?.qr && row.pairUntil > Date.now() ? unpack('wa-qr', { ...row, value: row.qr }) : null,
});
/** Opening an already active pairing window keeps the same device. */
export const connect = (project, id) =>
  control().store.transact(async (tx) => {
    await tx.lock('assistant', id);
    await owned(tx, 'assistant', project, id);
    const row = await tx.get('assistant_device', id);
    if (row && (row.registered || row.pairUntil > Date.now())) return status(row);
    if (row) await eraseDevice(tx, project, id);
    return status(tx.put('assistant_device', id, newDevice(project, id)));
  });
/** Reserve or renew the device lease across workers. */
export const acquire = (candidate, token) =>
  control().store.transact(async (tx) => {
    const row = await tx.get('assistant_device', candidate.id);
    if (!row || row.generation !== candidate.generation || (!row.registered && row.pairUntil <= Date.now()))
      return null;
    if (row.until > Date.now() && row.token !== token) return null;
    const p = await tx.get('project', row.project);
    if (!p?.key || p.deletedAt) return null;
    return tx.put('assistant_device', row.id, { ...row, token, until: Date.now() + WA_LEASE_MS });
  });
/** Change device state only if this socket still owns it. */
export const update = (device, change) =>
  control()
    .store.transact(async (tx) => {
      const row = await current(tx, device);
      const next = tx.put('assistant_device', row.id, { ...row, ...change(row) });
      return [row.state, next.state];
    })
    .then(([before, after]) => readiness(device.project, device.id, before, after));
/** Sealed QR material never reaches general project events or logs. */
export const qrState = (row, qr) => ({ state: 'pairing', qr: pack('wa-qr', row, qr) });
/** Unlinking invalidates workers and deletes all session keys. */
export const disconnect = (project, id) =>
  control()
    .store.transact(async (tx) => {
      await tx.lock('assistant', id);
      await owned(tx, 'assistant', project, id);
      const row = await tx.get('assistant_device', id);
      await eraseDevice(tx, project, id);
      return row?.state;
    })
    .then((before) => readiness(project, id, before, 'disconnected'));

/** Fresh generation fences every socket from a previous pairing attempt. */
const newDevice = (project, id) => ({
  id,
  assistant: id,
  project,
  generation: randomUUID(),
  privateByDefault: true,
  startedAt: Date.now(),
  pairUntil: Date.now() + WA_PAIR_MS,
  state: 'pairing',
});

/** Destroy the session and outstanding deliveries together; logout callbacks are fenced. */
async function eraseDevice(tx, project, id) {
  await clearCalendars(tx, project, id);
  await tx.delete('assistant_device', id);
  for (const kind of ['assistant_device_key', 'assistant_delivery'])
    for (const row of await tx.list(kind, { project })) if (row.assistant === id) await tx.delete(kind, row.id);
}
/** Process a provider revocation only for the socket that actually logged out. */
export const revoke = (d) =>
  control()
    .store.transact(async (tx) => {
      const row = await current(tx, d);
      await eraseDevice(tx, d.project, d.id);
      return row.state;
    })
    .then((before) => readiness(d.project, d.id, before, 'disconnected'));
/** The first registration must happen before the original consent window ends. */
export const register = (d, state) =>
  update(d, (row) => {
    if (!row.registered && row.pairUntil <= Date.now()) throw missing();
    return { state, registered: true, qr: null, privateByDefault: row.privateByDefault ?? !row.registered };
  });
