/**
 * Handing a project to another account. The owner offers it with a one-time
 * code; the recipient previews and accepts it. Accepting moves ownership in one
 * control transaction: the recipient becomes the owner, the old owner stays as
 * an administrator member, and credentials that acted as the old owner or as the
 * recipient's member are revoked. Billing follows afterwards (the stored key's
 * owner, then every replica's caches, in transfer-settle.ts); a crash in between
 * leaves a marker that maintenance repairs. The API key itself does not change (both sides are told).
 */
import { randomBytes } from 'node:crypto';
import { control, hash, fault, isConnector } from '../service.ts';
import { getProfile, projectKeyOwner } from '../../auth/service.ts';
import { notFound } from '../../../platform/errors.ts';
import { Status } from '../../../platform/http-status.ts';
import {
  DESKTOP_PROVIDERS,
  MS_PER_SECOND,
  TRANSFER_CODE_BYTES,
  TRANSFER_CODE_PREFIX,
  TRANSFER_TTL_S,
} from './constants.ts';
import { committed, newMarker } from './transfer-settle.ts';

// Moved to transfer-settle.ts; kept here so maintenance's import still resolves.
export { repairTransfers } from './transfer-settle.ts';

/** The control-store kind an offer is kept under, by its code's hash. */
const KIND = 'project_transfer';

/** What a transfer needs from outside the control plane, wired by the composition root. */
export interface TransferDeps {
  /** A person's plan on the hosted deployment, or null where there are no plans. */
  planOf: (userId: string) => Promise<string | null>;
  /** The outside accounts the project's key has connected, by name. */
  connected: (key: string) => string[];
  /** Drops every replica's cached owner of the project. */
  ownerChanged: (projectId: string) => Promise<void>;
}

/** A stored offer. */
interface Offer {
  /** The project offered. */
  project: string;
  /** The owner who offered it. */
  from: string;
  /** When the code stops working, in ms. */
  expiresAt: number;
}

/** The answer for a code that is wrong, used, cancelled or expired: one answer, so it reveals nothing. */
const invalidTransfer = () =>
  fault('invalid_transfer', 'This transfer code has expired or was cancelled.', Status.NOT_FOUND);

/** The answer while an Oya app on someone's own machine is connected to the project. */
const desktopConnected = () =>
  fault(
    'desktop_connected',
    'An Oya desktop app is connected to this project. Log out of it, then try again.',
    Status.CONFLICT,
  );

/** The live project `userId` owns, or 404: someone else's project is not acknowledged. */
async function ownedProject(tx, userId: string, id: string) {
  const p = await tx.get('project', id);
  if (!p || p.deletedAt || p.ownerUser !== userId) throw notFound('Project');
  return p;
}

/** Whether a session is a browser on someone's own machine, connected now with the project's key. */
export const isDesktopSession = (x) => x.state === 'ready' && !x.managed && DESKTOP_PROVIDERS.includes(x.provider);

/** Refuses while a browser on someone's own machine is connected to the project with its key. */
async function refuseDesktop(tx, project: string) {
  const ready = await tx.list('session', { project, states: ['ready'] });
  if (ready.some(isDesktopSession)) throw desktopConnected();
}

/** A new code, recognisable as a transfer code by its prefix. */
const newCode = () => `${TRANSFER_CODE_PREFIX}${randomBytes(TRANSFER_CODE_BYTES).toString('base64url')}`;

/**
 * Offers `id` to whoever redeems the code, replacing any pending offer. Answers
 * the code once (only its hash is stored), when it expires, and the connected
 * accounts the project keeps, by name.
 */
export async function offerTransfer(deps: TransferDeps, userId: string, id: string) {
  const code = newCode();
  const expiresAt = Date.now() + TRANSFER_TTL_S * MS_PER_SECOND;
  const p = await control().store.transact((tx) => storeOffer(tx, userId, id, hash(code), expiresAt));
  return { code, expiresAt, connected: deps.connected(control().projectKey(p)) };
}

/** The offer transaction: the owner's project, no desktop connected, one pending offer at a time. */
async function storeOffer(tx, userId: string, id: string, digest: string, expiresAt: number) {
  const p = await ownedProject(tx, userId, id);
  await refuseDesktop(tx, id);
  if (p.pendingTransfer) await tx.delete(KIND, p.pendingTransfer.id);
  tx.put(KIND, digest, { project: id, from: userId, expiresAt });
  p.pendingTransfer = { id: digest, expiresAt };
  tx.emit(id, 'project.transfer_offered', null, { expiresAt });
  return p;
}

/** Cancels the project's pending offer, if any. */
export async function cancelTransfer(userId: string, id: string) {
  await control().store.transact(async (tx) => {
    const p = await ownedProject(tx, userId, id);
    if (p.pendingTransfer) await tx.delete(KIND, p.pendingTransfer.id);
    delete p.pendingTransfer;
  });
  return { ok: true };
}

/**
 * Checks an offer: a transfer code, unexpired, not the caller's own, for a live
 * project its maker still owns. `read` is a transaction's get or the store's.
 */
async function checkOffer(read, code: unknown, userId: string): Promise<Offer> {
  if (typeof code !== 'string' || !code.trim().startsWith(TRANSFER_CODE_PREFIX)) throw invalidTransfer();
  const offer: Offer | null = await read(KIND, hash(code.trim()));
  // `<=`: at the instant it expires the owner's list stops showing it, so it stops working too.
  if (!offer || offer.expiresAt <= Date.now()) throw invalidTransfer();
  if (offer.from === userId)
    throw fault('transfer_to_self', 'This is your own transfer code. Send it to the new owner.', Status.BAD_REQUEST);
  const p = await read('project', offer.project);
  if (!p || p.deletedAt || p.ownerUser !== offer.from) throw notFound('Project');
  return offer;
}

/** Reads through the store, outside a transaction. */
const storeRead = (kind: string, id: string) => control().store.get(kind, id);

/** Whether this transfer would take a paid project onto a free plan, which is refused. */
async function paidToFree(deps: TransferDeps, from: string, to: string) {
  const [given, taking] = await Promise.all([deps.planOf(from), deps.planOf(to)]);
  return given !== null && given !== 'free' && taking === 'free';
}

/** What the recipient reviews before accepting: whose project, what comes with it, and whether a plan is needed. */
export async function previewTransfer(deps: TransferDeps, userId: string, code: unknown) {
  const offer = await checkOffer(storeRead, code, userId);
  const p = await control().store.get('project', offer.project);
  const [from, planRequired] = await Promise.all([getProfile(offer.from), paidToFree(deps, offer.from, userId)]);
  const connected = deps.connected(control().projectKey(p));
  const { expiresAt } = offer;
  return { project: p.id, projectName: p.name, fromEmail: from?.email ?? null, connected, expiresAt, planRequired };
}

/**
 * Accepts an offer: the caller becomes the project's owner. Refused for a paid
 * project onto a free plan, and when the project's key is no longer stored under
 * its owner (revoked meanwhile), since billing would then follow no one.
 */
export async function acceptTransfer(deps: TransferDeps, userId: string, code: unknown) {
  const offer = await checkOffer(storeRead, code, userId);
  if (await paidToFree(deps, offer.from, userId))
    throw fault('plan_mismatch', 'This project is on a paid plan. Upgrade to take it over.', Status.CONFLICT);
  await keyFollows(offer.project, offer.from);
  const email = (await getProfile(userId))?.email ?? null;
  const p = await control().store.transact((tx) => takeOver(tx, String(code).trim(), userId, email));
  await committed(p.id, p.transferPending, deps.ownerChanged);
  return { project: p.id, name: p.name };
}

/** Refuses (404) when the project's stored key is not under `from`: revoked meanwhile, billing would follow no one. */
async function keyFollows(project: string, from: string) {
  if ((await projectKeyOwner(project)) !== from) throw notFound('Project');
}

/** The accept transaction: the offer checked again inside it, so of two accepts exactly one wins. */
async function takeOver(tx, code: string, userId: string, email: string | null) {
  const offer = await checkOffer((kind, id) => tx.get(kind, id), code, userId);
  return transferProject(tx, await tx.get('project', offer.project), offer.from, userId, email);
}

/**
 * The one transfer both paths run (steps 3–9), the owner's accept and an admin's:
 * no desktop connected, any pending code spent, the new owner set and marked,
 * members swapped, the old roles' credentials revoked. One core, so the two cannot drift.
 */
async function transferProject(tx, p, from: string, to: string, toEmail: string | null, admin: string | null = null) {
  await refuseDesktop(tx, p.id);
  await hand(tx, p, from, to, admin ?? 'owner');
  await swapMembers(tx, p.id, from, to, toEmail);
  await revokeForTransfer(tx, p.id, to);
  tx.emit(p.id, 'project.transferred', null, { from, to, by: admin ? 'oya_admin' : 'owner' });
  return p;
}

/** Spends any pending code and makes `to` the owner, marking the project until billing has followed (see settle). */
async function hand(tx, p, from: string, to: string, by: string) {
  if (p.pendingTransfer) await tx.delete(KIND, p.pendingTransfer.id);
  delete p.pendingTransfer;
  Object.assign(p, { ownerUser: to, transferPending: newMarker(to, from, by) });
}

/** The account an admin hands a project to. */
export interface Recipient {
  /** Their user id. */
  id: string;
  /** Their email, shown to the old owner as where it went. */
  email: string | null;
}

/**
 * An Oya admin moves project `id` from `from` to `to` directly: no code, and the
 * owner is not asked. `from` is the owner the admin saw, so a stale page cannot
 * move a project away from whoever owns it now. Paid→Free is not refused (an
 * admin decides it on purpose); a connected desktop still is.
 */
export async function forceTransfer(ownerChanged: TransferDeps['ownerChanged'], move: Move) {
  const { id, from, to, actor } = move;
  if (to.id === from) throw fault('transfer_to_self', 'That account already owns this project.', Status.BAD_REQUEST);
  await keyFollows(id, from);
  const p = await control().store.transact((tx) => forceInTx(tx, move));
  await committed(p.id, p.transferPending, ownerChanged, actor);
  return { project: p.id, name: p.name };
}

/** The admin's transaction: the project still owned by the `from` the admin saw, then the shared core. */
async function forceInTx(tx, { id, from, to, actor }: Move) {
  return transferProject(tx, await ownedProject(tx, from, id), from, to.id, to.email, actor);
}

/** What an admin's transfer moves, from whom, to whom, and who did it. */
export interface Move {
  /** The project. */
  id: string;
  /** The owner the admin saw. */
  from: string;
  /** The new owner. */
  to: Recipient;
  /** The admin. */
  actor: string;
}

/** The recipient stops being a member (they own it now); the old owner becomes an administrator member. */
async function swapMembers(tx, project: string, from: string, to: string, toEmail: string | null) {
  const theirs = `${project}:${to}`;
  if (await tx.get('membership', theirs)) await tx.delete('membership', theirs);
  const id = `${project}:${from}`;
  await tx.get('membership', id);
  tx.put('membership', id, { id, project, userId: from, role: 'administrator', transferredTo: toEmail });
}

/**
 * Revokes what acted as the old owner, or as the recipient's member, since their
 * roles changed: the recipient's member credentials, owner-scoped connectors and
 * share links. Managed browsers' own credentials stay, so running browsers go on.
 */
async function revokeForTransfer(tx, project: string, to: string) {
  const now = Date.now();
  for (const c of await tx.list('credential', { project }))
    if (!c.revokedAt && c.role !== 'browser' && revokedByTransfer(c, to)) c.revokedAt = now;
}

/** Whether a credential stops at a transfer: the recipient's as a member, or one held by no member that a connector or share link uses. */
const revokedByTransfer = (c, to: string) =>
  c.memberUser === to || (!c.memberUser && (isConnector(c) || !!c.sessionId));
