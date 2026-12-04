/** Durable, ordered turns. A caller's idempotency key identifies a single message in its channel. */
import { control } from '../control/service.ts';
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import { clearCalendars, calendarCommand, calendarIntent, revokeExisting } from './calendar/store.ts';
import { privateChannelHelp } from './calendar/apps.ts';
import { resultPayload, digest, owned, pack, unpack, field, missing } from './records.ts';
import { destination, linkReply } from './identity.ts';
import { current, outbox, permits } from './whatsapp/index.ts';
import { accepted } from './dispatch.ts';
import { admit } from './admission.ts';
import { LIMITS, RECEIPT_TTL_MS } from './constants.ts';

/** Conversation key includes the channel so test contacts cannot alias real ones. */
export const threadKey = (project, assistant, channel, contact) => digest(project, assistant, channel, contact);
/** A message safe to expose to its owner. */
export const receipt = (row) => ({
  id: row.id,
  state: row.state,
  ...testTrace(row),
  ...receiptText(row),
});
/** An interrupted observer remains distinguishable from one that completed or failed. */
function testTrace(row) {
  if (row.channel !== 'test' || !row.trace) return {};
  if (row.traceUntil > Date.now()) return { trace: row.trace, tracePending: true };
  if (!row.traceUntil) return { trace: row.trace };
  return {
    trace: row.trace.map((s) => (s.status === 'handler pending' ? { ...s, status: 'handler outcome unavailable' } : s)),
  };
}
/** Pending private commands must also be redacted while a worker holds their lease. */
function receiptText(row) {
  const value = unpack('turn', row);
  if (calendarIntent(value.text)) return { text: '[Private calendar request]', reply: null };
  return value;
}
/** Store the message before acknowledging it, even when another replica owns the contact. */
export function submit(project, assistant, channel, body, store = control().store, device = null) {
  return store
    .transact((tx) => submitTurn(tx, project, assistant, channel, body, device))
    .then((row) => row && accepted(row));
}
/** Validate and persist the sender envelope under the assistant lock. */
export async function submitTurn(tx, project, assistant, channel, body, device = null) {
  const text = field(body, 'text', LIMITS.text);
  const contact = field(body, 'contact', LIMITS.contact);
  const thread = threadKey(project, assistant, device?.generation || channel, contact);
  const messageId = field(body, 'messageId', LIMITS.contact);
  const agent = await lockAssistant(tx, project, assistant);
  const row = { id: digest(thread, messageId), project, assistant, identity: thread, channel };
  const address = device ? await addressOf(tx, device, row, { body, contact, messageId }, agent) : {};
  return address ? accept(tx, { ...row, ...senderOf(row, device, contact), ...address }, text) : null;
}
/**
 * Who sent the turn, sealed, for the header an http tool sends its API: the WhatsApp number when
 * the device knows it (never the opaque linked-device id), otherwise the contact the caller named.
 * A tester turn keeps none: any operator can name any contact there, so it must not speak for one.
 */
function senderOf(row, device, contact: string) {
  if (row.channel === 'test') return {};
  const who = device ? device.phone : contact;
  return who ? { sender: pack('turn-sender', row, who) } : {};
}
/** Resolve a verified identity only after deduplicating by its original channel. */
async function accept(tx, input, text) {
  const existing = await tx.get('assistant_turn', input.id);
  if (existing) return previous(existing, text);
  const row = { ...input, thread: await destination(tx, input.identity) };
  const revoked = await revokeExisting(tx, row, text);
  if (revoked) return immediate(tx, row, text, revoked, true);
  await admit(tx, input);
  return admitted(tx, row, text);
}
/** Handle commands and replies under the same admission and ownership transaction. */
async function admitted(tx, row, text) {
  if (row.channel !== 'whatsapp' && calendarIntent(text)) return immediate(tx, row, text, privateChannelHelp, true);
  const calendar = await calendarCommand(tx, row, text);
  if (calendar) return immediate(tx, row, text, calendar, true);
  const reply = await command(tx, row, text);
  return reply ? immediate(tx, row, text, reply) : enqueue(tx, row, text);
}
/** Contact commands are handled deterministically before the model. */
async function command(tx, row, text) {
  if (text.toLowerCase() === 'forget me') {
    await forget(tx, row.project, row.assistant, row.thread);
    return 'I forgot our conversation.';
  }
  return linkReply(tx, row, text);
}
/** Publish command results through the same durable outbox. */
async function immediate(tx, row, text, reply, privateCalendar = false) {
  const payload = resultPayload(row, text, reply, privateCalendar);
  const turn = { ...row, ...payload, state: 'completed', expiresAt: Date.now() + RECEIPT_TTL_MS };
  const result = tx.put('assistant_turn', row.id, turn);
  await outbox(tx, row, reply);
  tx.emit(row.project, 'assistant.reply.ready', null, { assistantId: row.assistant, messageId: row.id });
  return receipt(result);
}
/** Lock the definition across enqueue and erasure. */
async function lockAssistant(tx, project, id) {
  await tx.lock('assistant', id);
  return owned(tx, 'assistant', project, id);
}
/** A retried ID must describe the same request. */
function previous(row, text) {
  const message = receipt(row);
  const same = row.privateCalendar ? row.inputHash === digest(row.id, text) : unpack('turn', row).text === text;
  if (!same) throw new HttpError(Status.CONFLICT, 'Message ID already used with different text');
  return message;
}
/** Queue order and the readable receipt are committed together. */
async function enqueue(tx, row, text) {
  const { thread: id, project, assistant } = row;
  const existing = await tx.get('assistant_thread', id);
  const thread = existing || { id, project, assistant, pending: [], state: 'idle' };
  const ordinary = row.channel !== 'whatsapp' || !calendarIntent(text);
  const seen = existing?.ordinarySeen ?? !!existing;
  queueThread(tx, thread, row.id, seen || ordinary);
  return queuedReceipt(tx, row, text, ordinary && !seen);
}
/** Append one admitted turn without disturbing an active lease. */
function queueThread(tx, thread, messageId, ordinarySeen) {
  if (thread.pending.length >= LIMITS.pending)
    throw new HttpError(Status.TOO_MANY_REQUESTS, 'Conversation queue is full');
  const state = thread.state === 'idle' ? 'queued' : thread.state;
  const pending = [...thread.pending, messageId];
  tx.put('assistant_thread', thread.id, { ...thread, ordinarySeen, pending, state });
}
/** Bind the first ordinary contact marker and idempotency key to the same committed turn. */
function queuedReceipt(tx, row, text, firstContact) {
  const value = pack('turn', row, { text });
  const turn = { ...row, state: 'queued', firstContact, value };
  return receipt(tx.put('assistant_turn', row.id, turn));
}
/** Poll one assistant's message after an accepted send. */
export async function message(project, assistant, id) {
  const row = await owned(control().store, 'assistant_turn', project, id);
  if (row.assistant !== assistant) throw missing();
  const delivery = await control().store.get('assistant_delivery', id);
  return { ...receipt(row), ...(delivery && { delivery: delivery.state }) };
}
/** Remove a contact's memory and all saved replies, invalidating any in-flight worker. */
export async function forget(tx, project, assistant, thread) {
  const target = await destination(tx, thread);
  const ids = await unlink(tx, project, target);
  await tx.delete('assistant_thread', target);
  for (const row of await tx.list('assistant_link', { project }))
    if (ids.has(row.thread)) await tx.delete('assistant_link', row.id);
  await clearCalendars(tx, project, assistant, ids);
  await forgetTurns(tx, project, assistant, ids);
}
/** Remove pending delivery and its saved turn together. */
async function forgetTurns(tx, project, assistant, ids) {
  for (const row of await tx.list('assistant_turn', { project }))
    if (row.assistant === assistant && ids.has(row.thread)) {
      await tx.delete('assistant_turn', row.id);
      await tx.delete('assistant_delivery', row.id);
    }
}
/** Serialize erasure against new messages for the same assistant. */
export const forgetContact = (project, assistant, channel, contact) =>
  control().store.transact(async (tx) => {
    await lockAssistant(tx, project, assistant);
    await forget(tx, project, assistant, threadKey(project, assistant, channel, contact));
  });

/** Remove verified aliases and retain their previous conversation keys for erasure. */
async function unlink(tx, project, target) {
  const ids = new Set([target]);
  for (const row of await tx.list('assistant_identity', { project }))
    if (row.thread === target) {
      ids.add(row.id);
      await tx.delete('assistant_identity', row.id);
    }
  return ids;
}

/** Bind received and outbound messages to the verified linked device. */
async function addressOf(tx, device, row, { body, contact, messageId }, agent) {
  const live = await current(tx, device);
  const senderPhone = device.phone ? pack('wa-sender', row, device.phone) : undefined;
  if (!permits(agent, live, { ...row, senderPhone })) return null;
  const calendarIdentity =
    device.senderLid && digest(row.project, row.assistant, device.generation, 'wa-lid', device.senderLid);
  // The contact's own message id, sealed like their address: a reaction has to name the message it lands on.
  const address = pack('wa-address', row, body.address || contact);
  const sealed = { address, inbound: pack('wa-inbound', row, messageId) };
  return { generation: device.generation, senderPhone, calendarIdentity, ...sealed };
}
