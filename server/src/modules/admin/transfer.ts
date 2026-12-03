/**
 * An Oya admin moving a project from one account to another, for support: no
 * code, and the owner is not asked. The transfer itself is the control plane's
 * (the same core the owner's accept runs); this checks what the admin sent and
 * finds the recipient.
 */
import { HttpError, invalid, notFound } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import { forceTransfer } from '../control/membership.ts';
import { reasonOf } from './billing.ts';
import { profileById } from './repository.ts';

/** Drops every replica's cached owner of a project, from the composition root. */
export type OwnerChanged = (projectId: string) => Promise<void>;

/** A non-empty user id, or a 400 naming the field. */
function userIdOf(field: string, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid(field, 'a user id', value);
  return value.trim();
}

/** What an admin's transfer request asks: from whom (the owner they saw), to whom, and why. */
function requested(body: Record<string, unknown>) {
  const reason = reasonOf(body.reason);
  return { reason, from: userIdOf('fromUserId', body.fromUserId), toId: userIdOf('toUserId', body.toUserId) };
}

/** An admin's transfer request body. */
type Body = Record<string, unknown>;

/** What an admin's transfer did: the project, and who, whom and why for the audit. */
export interface Moved {
  /** The project's id. */
  project: string;
  /** Its name. */
  name: string;
  /** The old owner. */
  from: string;
  /** The new owner. */
  to: string;
  /** Why the admin moved it. */
  reason: string;
}

/** Postgres's answer to a value that is not a valid uuid: no account can have such an id. */
const INVALID_TEXT = '22P02';

/** A storage error with its database code. */
interface Coded {
  /** The database's error code. */
  code?: string;
}

/** A malformed id finds no account (404, not a 500); any other storage failure stands. */
function notAnId(e: Coded) {
  if (e?.code === INVALID_TEXT) return null;
  throw e;
}

/** The recipient by id, with their email, or 404 when no account has it. */
async function recipient(id: string) {
  const profile = await profileById(id).catch(notAnId);
  if (!profile) throw notFound('Account');
  return { id, email: profile.email ?? null };
}

/** Moves project `id` from `body.fromUserId` (the owner the admin saw) to `body.toUserId`, for `body.reason`. */
export async function adminTransfer(ownerChanged: OwnerChanged, id: string, body: Body, admin: string): Promise<Moved> {
  const { reason, from, toId } = requested(body);
  // An admin taking a customer's project for themselves needs another admin to do it.
  if (toId === admin)
    throw new HttpError(Status.FORBIDDEN, 'Ask another admin to transfer a project to you.', {
      code: 'transfer_to_admin',
    });
  const moved = await forceTransfer(ownerChanged, { id, from, to: await recipient(toId), actor: admin });
  return { ...moved, from, to: toId, reason };
}
