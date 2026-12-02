/**
 * Handing a project to another account. The owner offers it with a one-time
 * code; the recipient previews and accepts it. Accepting moves ownership in one
 * control transaction: the recipient becomes the owner, the old owner stays as
 * an administrator member, and credentials that acted as the old owner or as the
 * recipient's member are revoked. Billing follows afterwards (the stored key's
 * owner, then every replica's caches); a crash in between leaves a marker that
 * maintenance repairs. The API key itself does not change (both sides are told).
 */
import { randomBytes } from 'node:crypto';
import { control, hash, fault, isConnector } from '../service.ts';
import { getProfile, projectKeyOwner, reassignProjectKey } from '../../auth/service.ts';
import { audit } from '../../../platform/audit.ts';
import { notFound } from '../../../platform/errors.ts';
import { Status } from '../../../platform/http-status.ts';
import {
  DESKTOP_PROVIDERS,
  MS_PER_SECOND,
  TRANSFER_CODE_BYTES,
  TRANSFER_CODE_PREFIX,
  TRANSFER_TTL_S,
} from './constants.ts';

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

/** Refuses while a browser on someone's own machine is connected to the project with its key. */
async function refuseDesktop(tx, project: string) {
  const ready = await tx.list('session', { project, states: ['ready'] });
  if (ready.some((x) => !x.managed && DESKTOP_PROVIDERS.includes(x.provider))) throw desktopConnected();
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
  if ((await projectKeyOwner(offer.project)) !== offer.from) throw notFound('Project');
  const email = (await getProfile(userId))?.email ?? null;
  const p = await control().store.transact((tx) => takeOver(tx, String(code).trim(), userId, email));
  await settle(p.id, offer.from, userId, deps.ownerChanged);
  return { project: p.id, name: p.name };
}

/** The accept transaction (steps 1–9): checked again inside it, so of two accepts exactly one wins. */
async function takeOver(tx, code: string, userId: string, email: string | null) {
  const offer = await checkOffer((kind, id) => tx.get(kind, id), code, userId);
  const p = await tx.get('project', offer.project);
  await refuseDesktop(tx, p.id);
  await hand(tx, p, code, userId);
  await swapMembers(tx, p.id, offer.from, userId, email);
  await revokeForTransfer(tx, p.id, userId);
  tx.emit(p.id, 'project.transferred', null, { from: offer.from, to: userId });
  return p;
}

/** Spends the code and makes `userId` the owner, marking the project until billing has followed (see settle). */
async function hand(tx, p, code: string, userId: string) {
  await tx.delete(KIND, hash(code));
  delete p.pendingTransfer;
  Object.assign(p, { ownerUser: userId, transferPending: { to: userId } });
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

/**
 * After the transaction (steps 10–12): the stored key follows the new owner, caches
 * drop the old one, and the marker is cleared. Best effort: what fails here is
 * repaired by maintenance while the marker stands, so the accept still succeeds.
 */
async function settle(project: string, from: string | null, to: string, ownerChanged?: (id: string) => Promise<void>) {
  try {
    await follow(project, to, ownerChanged);
    audit({ action: 'project.transfer', actorUser: to, targetType: 'project', targetId: project, meta: { from } });
  } catch (e) {
    console.error(`[transfer] ${project} has its new owner; billing catches up at the next maintenance:`, e.message);
  }
}

/** Steps 10–12, in order: the stored key, every replica's caches, then the marker. */
async function follow(project: string, to: string, ownerChanged?: (id: string) => Promise<void>) {
  // No row moved means the key was deleted meanwhile: keep the marker, so it is logged until someone looks.
  if (!(await reassignProjectKey(project, to))) throw new Error('no stored key opens this project any more');
  await ownerChanged?.(project);
  await clearMarker(project, to);
}

/** Clears the marker only if the project still belongs to `to`: a later transfer keeps its own. */
async function clearMarker(project: string, to: string) {
  await control().store.transact(async (tx) => {
    const p = await tx.get('project', project);
    if (p?.ownerUser === to && p.transferPending?.to === to) delete p.transferPending;
  });
}

/** A project as maintenance lists it, with the fields a repair reads. */
interface Marked {
  /** The project's id. */
  id: string;
  /** Its owner now. */
  ownerUser?: string;
  /** Set while billing has not followed a transfer yet. */
  transferPending?: unknown;
  /** Set once the project is deleted; its erasure is not a transfer's to repair. */
  deletedAt?: number;
}

/** Maintenance: finishes every transfer a crash left half done, from the projects it already listed. */
export async function repairTransfers(projects: Marked[]) {
  for (const p of projects.filter((x) => x.transferPending && x.ownerUser && !x.deletedAt)) await repairOne(p);
}

/** Repairs one project; one with no stored key left has nothing to bill, so its marker is cleared once, with a warning. */
async function repairOne(p: Marked) {
  if (await projectKeyOwner(p.id)) return settle(p.id, null, p.ownerUser as string);
  console.warn(`[transfer] ${p.id} has no stored key any more; nothing to move`);
  await clearMarker(p.id, p.ownerUser as string);
}
