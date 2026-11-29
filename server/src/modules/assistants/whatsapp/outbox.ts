/** A saved WhatsApp reply is delivered once. An uncertain remote send stays visible for reconciliation. */
import { RECEIPT_TTL_MS, SERVER_ACK } from '../constants.ts';
import { randomUUID } from 'node:crypto';
import { control } from '../../control/service.ts';
import { pack, unpack } from '../records.ts';
import { mayRead } from '../calendar/store.ts';
import { current } from './store.ts';

/** Enqueue the reply in the same transaction as memory and the completed turn. */
export async function outbox(tx, turn, reply) {
  if (turn.channel !== 'whatsapp' || !reply || !turn.address) return;
  const { id, project, assistant, generation } = turn;
  const sequence = await nextSequence(tx, turn);
  if (!sequence) return;
  const value = pack('wa-reply', turn, reply);
  const origin = { id, project, assistant, generation, address: turn.address, calendarFence: turn.calendarFence };
  writeDelivery(tx, origin, sequence, value);
}
/** Use a stable provider message ID across local acknowledgement recovery. */
function writeDelivery(tx, origin, sequence, value) {
  const providerId = randomUUID().replaceAll('-', '').toUpperCase();
  const row = { ...origin, sequence, providerId, state: 'queued', expiresAt: Date.now() + RECEIPT_TTL_MS, value };
  tx.put('assistant_delivery', origin.id, row);
}
/** Reserve the outbound send before contacting WhatsApp. A process crash leaves it uncertain. */
async function reserve(tx, d, id) {
  await current(tx, d);
  const row = await tx.get('assistant_delivery', id);
  if (row?.state !== 'queued' || row.assistant !== d.id || row.generation !== d.generation) return null;
  if (row.calendarFence && !(await mayRead(tx, row.calendarFence))) {
    await tx.delete('assistant_delivery', id);
    return null;
  }
  return tx.put('assistant_delivery', id, { ...row, state: 'unknown' });
}
/** A successful library submission leaves a provider receipt, independently of read receipts. */
async function deliver(d, socket, id) {
  const row = await control().store.transact((tx) => reserve(tx, d, id));
  if (!row) return;
  const jid = unpack('wa-address', { ...row, value: row.address });
  const sent = await socket.sendMessage(jid, { text: unpack('wa-reply', row) }, { messageId: row.providerId });
  if (!sent?.key?.id) return;
  await submitted(d, id, row, sent.key.id);
}
/** Preserve an uncertain state when no transport receipt arrived. */
async function submitted(d, id, row, providerId) {
  await control().store.transact(async (tx) => {
    const done = { ...row, state: 'submitted', expiresAt: Date.now() + RECEIPT_TTL_MS, providerId };
    if ((await tx.get('assistant_delivery', id))?.generation === d.generation) tx.put('assistant_delivery', id, done);
  });
}
/** Drain only deliveries owned by this linked assistant. */
export async function flush(d, socket) {
  const rows = await control().store.list('assistant_delivery', { project: d.project, states: ['queued'] });
  rows.sort((a, b) => (a.sequence ?? a.expiresAt - RECEIPT_TTL_MS) - (b.sequence ?? b.expiresAt - RECEIPT_TTL_MS));
  for (const row of rows) if (row.assistant === d.id) await deliver(d, socket, row.id);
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
