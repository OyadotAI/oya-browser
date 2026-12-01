/** Distributed inbound limits count new messages including commands; transport retries reuse their original receipt. */
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import { INBOUND_WINDOW_MS, CONTACT_WINDOW_MAX, PROJECT_WINDOW_MAX } from './constants.ts';
/** What a refused inbound message reports. */
const MESSAGE_LIMIT = 'Assistant message limit reached. Try again later.';
/**
 * One counter expires after its time bucket closes. `reason` is what a refusal says; `window` is how long one bucket counts, a minute unless the caller says.
 */
export async function count(tx, project, id, limit, now, { reason = MESSAGE_LIMIT, window = INBOUND_WINDOW_MS } = {}) {
  const old = await tx.get('assistant_quota', id);
  const fresh = !old || old.expiresAt <= now;
  const used = fresh ? 0 : old.used;
  if (used >= limit) throw new HttpError(Status.TOO_MANY_REQUESTS, reason);
  const expiresAt = fresh ? now + window : old.expiresAt;
  tx.put('assistant_quota', id, { id, project, expiresAt, used: used + 1 });
}
/** Apply project and contact ceilings in the same transaction as enqueue. */
export async function admit(tx, row) {
  const now = Date.now();
  await count(tx, row.project, row.project, PROJECT_WINDOW_MAX, now);
  await count(tx, row.project, row.identity, CONTACT_WINDOW_MAX, now);
}
