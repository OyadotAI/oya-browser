/** A builder can grant an integration message submission for exactly one assistant without distributing a project key. */
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { control } from '../control/service.ts';
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import { owned, pack, unpack, missing } from './records.ts';
import { accepted } from './dispatch.ts';
import { submitTurn } from './inbox.ts';
import { SIGNATURE_WINDOW_MS, SIGNING_BYTES } from './constants.ts';

/** Rotate atomically. The API returns the new secret only on rotation. */
export async function rotate(project, id) {
  const secret = randomBytes(SIGNING_BYTES).toString('base64url');
  await control().store.transact(async (tx) => {
    const row = await owned(tx, 'assistant', project, id);
    tx.put('assistant', id, { ...row, inbound: pack('inbound', row, secret) });
  });
  return { secret };
}

/** Timestamp, assistant, contact, retry key and text are signed in a fixed order independent of JSON formatting. */
function verify(row, body, timestamp, signature) {
  if (!body || !current(timestamp) || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const payload = JSON.stringify([timestamp, row.id, body.contact, body.messageId, body.text]);
  const secret = unpack('inbound', { ...row, value: row.inbound });
  const expected = createHmac('sha256', secret).update(payload).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
/** Authenticate inbound traffic without allowing it to read replies, instructions or other contact data. */
export function receive(id, body, timestamp, signature) {
  return control()
    .store.transact((tx) => signedTurn(tx, id, body, timestamp, signature))
    .then(accepted);
}
/** Serialize signature verification, key rotation and accepting the message. */
async function signedTurn(tx, id, body, timestamp, signature) {
  await tx.lock('assistant', id);
  const row = await tx.get('assistant', id);
  if (!row?.inbound || !verify(row, body, timestamp, signature))
    throw new HttpError(Status.UNAUTHORIZED, 'Invalid assistant signature');
  const project = await tx.get('project', row.project);
  if (!project?.key || project.deletedAt) throw missing();
  const turn = await submitTurn(tx, row.project, id, 'webhook', body);
  return { id: turn.id, state: turn.state };
}

/** Limit signed message replay time independently of sender clocks. */
function current(timestamp) {
  const at = Number(timestamp);
  return Number.isSafeInteger(at) && Math.abs(Date.now() - at) <= SIGNATURE_WINDOW_MS;
}
