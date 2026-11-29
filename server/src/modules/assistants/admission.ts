/** Distributed inbound limits count new messages including commands; transport retries reuse their original receipt. */
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import { INBOUND_WINDOW_MS, CONTACT_WINDOW_MAX, PROJECT_WINDOW_MAX } from './constants.ts';
/** One counter expires after its time bucket closes. */
export async function count(tx, project, id, limit, now, reason = 'Assistant message limit reached. Try again later.') {
  const old = await tx.get('assistant_quota', id);
  const fresh = !old || old.expiresAt <= now;
  const used = fresh ? 0 : old.used;
  if (used >= limit) throw new HttpError(Status.TOO_MANY_REQUESTS, reason);
  const expiresAt = fresh ? now + INBOUND_WINDOW_MS : old.expiresAt;
  tx.put('assistant_quota', id, { id, project, expiresAt, used: used + 1 });
}
/** Apply project and contact ceilings in the same transaction as enqueue. */
export async function admit(tx, row) {
  const now = Date.now();
  await count(tx, row.project, row.project, PROJECT_WINDOW_MAX, now);
  await count(tx, row.project, row.identity, CONTACT_WINDOW_MAX, now);
}
