/** A saved WhatsApp reply is delivered once. An uncertain remote send stays visible for reconciliation. */
import { RECEIPT_TTL_MS, SERVER_ACK } from '../constants.ts';
import { randomUUID } from 'node:crypto';
import { control } from '../../control/service.ts';
import { pack, unpack } from '../records.ts';
import { mayRead } from '../calendar/store.ts';
import { deviceEvent } from './observers.ts';
import { permits } from './policy.ts';
import { current } from './store.ts';

/** Enqueue the reply in the same transaction as memory and the completed turn. */
export async function outbox(tx, turn, reply, observeDelivery = false, reaction?) {
  if (turn.channel !== 'whatsapp' || !reply || !turn.address) return;
  const sequence = await nextSequence(tx, turn);
  if (!sequence) return;
  const value = pack('wa-reply', turn, reply);
  const origin = { ...deliveryOrigin(turn), ...(reaction && { reaction: pack('wa-reaction', turn, reaction) }) };
  writeDelivery(tx, origin, sequence, value, observeDelivery);
  return true;
}
/** Carry only routing fields and the sealed identity into the pending delivery. */
function deliveryOrigin({ id, project, assistant, generation, senderPhone, address, inbound, calendarFence }) {
  return { id, project, assistant, generation, senderPhone, address, inbound, calendarFence };
}
/** Use a stable provider message ID across local acknowledgement recovery. */
function writeDelivery(tx, origin, sequence, value, observeDelivery) {
  const providerId = randomUUID().replaceAll('-', '').toUpperCase();
  const expiresAt = Date.now() + RECEIPT_TTL_MS;
  const row = { ...origin, sequence, observeDelivery, providerId, state: 'queued', expiresAt, value };
  tx.put('assistant_delivery', origin.id, row);
}
/** Reserve the outbound send before contacting WhatsApp. A process crash leaves it uncertain. */
async function reserve(tx, d, id) {
  await tx.lock('assistant', d.id);
  const device = await current(tx, d);
  const row = await tx.get('assistant_delivery', id);
  if (row?.state !== 'queued' || row.assistant !== d.id || row.generation !== d.generation) return null;
  if (!(await deliverable(tx, device, row))) return dropQueued(tx, id);
  return tx.put('assistant_delivery', id, { ...row, owner: d.token, state: 'unknown' });
}
/** Suppress a queued send permanently when its authorization no longer holds. */
async function dropQueued(tx, id) {
  await tx.delete('assistant_delivery', id);
  return null;
}
/** Recheck both the sender policy and any outstanding private calendar permission. */
async function deliverable(tx, device, row) {
  return (
    permits(await tx.get('assistant', device.id), device, row) &&
    (!row.calendarFence || (await mayRead(tx, row.calendarFence)))
  );
}
/** A successful library submission leaves a provider receipt, independently of read receipts. */
async function deliver(d, socket, id) {
  const row = await control().store.transact((tx) => reserve(tx, d, id));
  if (!row) return;
  const sent = await send(d, socket, row);
  if (!sent?.key?.id) return uncertain(d, row);
  await submitted(d, id, row, sent.key.id);
}
/** Capture transport failure independently of ciphertext and receipt handling. */
async function send(d, socket, row) {
  const jid = unpack('wa-address', { ...row, value: row.address });
  await react(socket, row, jid).catch(() => {});
  return socket
    .sendMessage(jid, { text: unpack('wa-reply', row) }, { messageId: row.providerId })
    .catch(async (error) => {
      await uncertain(d, row);
      throw error;
    });
}
/**
 * React to the contact's own message just before the words go out, as a person does. It is a courtesy: a failure
 * is swallowed by the caller and it is never retried, so it cannot hold back or fail the reply.
 */
async function react(socket, row, jid) {
  if (!row.inbound || !row.reaction) return;
  const id = unpack('wa-inbound', { ...row, value: row.inbound });
  const text = unpack('wa-reaction', { ...row, value: row.reaction });
  await socket.sendMessage(jid, { react: { text, key: { remoteJid: jid, fromMe: false, id } } });
}
/** Preserve an uncertain state when no transport receipt arrived. */
async function submitted(d, id, row, providerId) {
  const changed = await control().store.transact(async (tx) => {
    const saved = await tx.get('assistant_delivery', id);
    if (saved?.state !== 'unknown' || saved.generation !== d.generation) return false;
    const expiresAt = Date.now() + RECEIPT_TTL_MS;
    tx.put('assistant_delivery', id, { ...saved, state: 'submitted', expiresAt, providerId });
    return true;
  });
  if (changed && row.observeDelivery) await deviceEvent(d.project, d.id, 'reply.submitted', id);
}
/** Flag a missing acknowledgement only once and never replay the remote send. */
async function uncertain(d, row) {
  if (!row.observeDelivery) return;
  const changed = await control().store.transact(async (tx) => {
    const saved = await tx.get('assistant_delivery', row.id);
    if (saved?.state !== 'unknown' || saved.generation !== d.generation || saved.uncertain) return false;
    tx.put('assistant_delivery', row.id, { ...saved, uncertain: true });
    return true;
  });
  if (changed) await deviceEvent(d.project, d.id, 'delivery.uncertain', row.id);
}
/** A concurrent flush cannot treat an ongoing send on this process as abandoned. */
const sending = new Set<string>();
/** Always release the reservation marker after a send or a failed receipt write. */
async function sendQueued(d, socket, row) {
  if (sending.has(row.id)) return;
  sending.add(row.id);
  try {
    await deliver(d, socket, row.id);
  } finally {
    sending.delete(row.id);
  }
}
/** Drain only deliveries owned by this linked assistant. */
export async function flush(d, socket) {
  const rows = await control().store.list('assistant_delivery', { project: d.project, states: ['queued', 'unknown'] });
  rows.sort((a, b) => (a.sequence ?? a.expiresAt - RECEIPT_TTL_MS) - (b.sequence ?? b.expiresAt - RECEIPT_TTL_MS));
  for (const row of rows) {
    if (row.assistant !== d.id || row.generation !== d.generation) continue;
    if (row.state === 'queued') await sendQueued(d, socket, row);
    else if ((row.owner !== d.token || !sending.has(row.id)) && !row.uncertain) await uncertain(d, row);
  }
}

/** Reconcile a lost send response against WhatsApp's own acknowledgement for the persisted outbound ID. */
export async function acknowledge(d, updates) {
  const ids = new Set(updates.filter((u) => u.key?.fromMe && u.update?.status >= SERVER_ACK).map((u) => u.key.id));
  if (!ids.size) return;
  const rows = await control().store.list('assistant_delivery', { project: d.project, states: ['unknown'] });
  for (const row of rows)
    if (row.assistant === d.id && row.generation === d.generation && ids.has(row.providerId))
      await submitted(d, row.id, row, row.providerId);
}

/** Serialize the saved delivery order, including two replies committed in the same millisecond. */
async function nextSequence(tx, turn) {
  const d = await tx.get('assistant_device', turn.assistant);
  if (d?.generation !== turn.generation) return null;
  const sequence = Math.max(Date.now(), (d.deliverySequence || 0) + 1);
  tx.put('assistant_device', d.id, { ...d, deliverySequence: sequence });
  return sequence;
}
