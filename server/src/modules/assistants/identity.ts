/** Single-use proof of an assistant contact's control, issued and consumed only from authenticated gateways. */
import { randomBytes, createHash } from 'node:crypto';
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import { pack, unpack } from './records.ts';
import { LIMITS, LINK_BYTES, LINK_MS } from './constants.ts';

/** Route future turns to the verified conversation, otherwise the sender's own thread. */
export async function destination(tx, identity) {
  const mapping = await tx.get('assistant_identity', identity);
  return mapping?.thread || identity;
}
/** Hash secret codes at rest; the delivered reply is sealed like every message. */
const codeId = (assistant, code) =>
  createHash('sha256')
    .update(assistant + '/' + code)
    .digest('hex');
/** Issue a secret only through the requesting contact's authenticated reply path. */
async function issue(tx, row) {
  const code = randomBytes(LINK_BYTES).toString('base64url');
  const id = codeId(row.assistant, code);
  const { project, assistant, thread, channel } = row;
  tx.put('assistant_link', id, { id, project, assistant, thread, channel, expiresAt: Date.now() + LINK_MS });
  return (
    'Send /link ' + code + ' from your other channel within 10 minutes. Share this code only with your own account.'
  );
}
/** Never merge outstanding turns into another lease. */
async function idle(tx, id) {
  const thread = await tx.get('assistant_thread', id);
  if (thread?.pending.length)
    throw new HttpError(Status.CONFLICT, 'Wait for the current reply before linking accounts');
  return thread;
}
/** Open only a stored contact memory. */
const history = (t) => (t?.value ? unpack('memory', t) : []);
/** Preserve both contacts’ bounded memories and move the sending identity onto the verified thread. */
async function merge(tx, row, target) {
  const source = await idle(tx, row.thread),
    dest = await idle(tx, target);
  const joined = [...history(source), ...history(dest)].slice(-LIMITS.history);
  const base = dest || { id: target, project: row.project, assistant: row.assistant, pending: [], state: 'idle' };
  tx.put('assistant_thread', target, { ...base, value: pack('memory', base, joined) });
  await tx.delete('assistant_thread', row.thread);
  const { project, assistant, thread: id } = row;
  tx.put('assistant_identity', id, { id, project, assistant, thread: target });
}
/** A contact may link one unlinked identity into an existing group. */
async function redeem(tx, row, code) {
  const link = await tx.get('assistant_link', codeId(row.assistant, code));
  if (!link || link.expiresAt <= Date.now() || link.channel === row.channel || row.thread === link.thread)
    throw new HttpError(Status.BAD_REQUEST, 'Invalid or expired link code');
  const target = await destination(tx, link.thread);
  await requireUnlinked(tx, row, target);
  await merge(tx, row, target);
  await tx.delete('assistant_link', link.id);
  return 'Your conversations are linked. You can continue here.';
}
/** Consume link commands before the model sees a code. */
export async function linkReply(tx, row, text) {
  if (row.channel === 'test') return null;
  if (text === '/link') return issue(tx, row);
  if (text.startsWith('/link ')) return redeem(tx, row, text.slice('/link '.length));
  return null;
}

/** Reject cycles and group-to-group merges. */
async function requireUnlinked(tx, row, target) {
  if (
    row.identity !== row.thread ||
    target === row.thread ||
    (await tx.list('assistant_identity', { project: row.project })).some((a) => a.thread === row.thread)
  )
    throw new HttpError(Status.CONFLICT, 'This contact is already linked');
}
