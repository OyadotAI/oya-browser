/** Private per-assistant WhatsApp reply settings and the sender gate shared by every delivery stage. */
import { HttpError } from '../../../platform/errors.ts';
import { Status } from '../../../platform/http-status.ts';
import { control } from '../../control/service.ts';
import { LIMITS } from '../constants.ts';
import { owned, pack, unpack } from '../records.ts';

/** Bound input before deduplication and keep typed numbers out of logs and errors. */
function numberAt(value, index) {
  const number = typeof value === 'string' && value.length <= LIMITS.phoneText && value.trim().replace(/[ ()-]/g, '');
  if (!number || !/^\+[1-9]\d{1,14}$/.test(number))
    throw new HttpError(Status.BAD_REQUEST, 'Enter an international phone number on line ' + (index + 1) + '.');
  return number;
}
/** The policy API admits exactly the documented mode and list fields. */
function validFields(body) {
  return (
    ['all', 'allowlist', 'nobody'].includes(body?.mode) &&
    Array.isArray(body.numbers) &&
    Object.keys(body).every((key) => key === 'mode' || key === 'numbers')
  );
}
/** A rejected edit leaves the previous policy intact. */
function validated(body) {
  if (!validFields(body)) throw new HttpError(Status.BAD_REQUEST, 'Invalid WhatsApp reply settings.');
  if (body.numbers.length > LIMITS.allowedPhones)
    throw new HttpError(Status.BAD_REQUEST, 'Use up to ' + LIMITS.allowedPhones + ' phone numbers.');
  return { mode: body.mode, numbers: [...new Set(body.numbers.map(numberAt))] };
}
/** Only an already-registered legacy device inherits unrestricted replies. */
function effective(agent, device) {
  if (agent.replyPolicy) return unpack('wa-policy', { ...agent, value: agent.replyPolicy });
  return { mode: device?.registered && !device.privateByDefault ? 'all' : 'nobody', numbers: [] };
}
/** Read a consistent default or the privately saved administrator choice. */
export const readPolicy = (project, id) =>
  control().store.transact(async (tx) => {
    await tx.lock('assistant', id);
    const agent = await owned(tx, 'assistant', project, id);
    return effective(agent, await tx.get('assistant_device', id));
  });
/** Save separately from rotating WhatsApp credentials and assistant definition edits. */
export const savePolicy = (project, id, body) =>
  control().store.transact(async (tx) => {
    await tx.lock('assistant', id);
    const agent = await owned(tx, 'assistant', project, id);
    const chosen = validated(body);
    tx.put('assistant', id, { ...agent, replyPolicy: pack('wa-policy', agent, chosen) });
    return chosen;
  });
/** Obtain a phone number only from the transport's direct sender identity. */
export function senderPhone(jid) {
  const digits = /^([1-9]\d{1,14})(?::\d+)?@s\.whatsapp\.net$/.exec(jid)?.[1];
  return digits ? '+' + digits : null;
}
/** Compare the sealed sender identity under the current policy. Unresolvable LIDs remain private. */
export function permits(agent, device, turn) {
  if (!agent || !device || agent.id !== device.id || agent.project !== device.project) return false;
  const policy = effective(agent, device);
  if (policy.mode === 'all') return true;
  if (policy.mode !== 'allowlist' || !turn.senderPhone) return false;
  return policy.numbers.includes(unpack('wa-sender', { ...turn, value: turn.senderPhone }));
}
