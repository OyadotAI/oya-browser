/**
 * Per-user API keys: registering, listing, revoking and minting them, and
 * resolving which account owns one. Only a key's digest is ever stored.
 */

import { sealText } from '../../platform/secrets.ts';
import { control, projectId } from '../control/service.ts';
import type { Row } from '../../platform/storage/index.ts';
import { findKey, insertKeys, claimAgentKey, keysOf, deleteKey, touchKey } from './repository.ts';
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import {
  cacheKey,
  generateKey,
  isEnvKey,
  isFleetToken,
  keyCache,
  keyDigest,
  keyPrefix,
  noteAgentKey,
  uncacheKey,
} from './keys.ts';
import {
  API_KEY_MAX_DAYS,
  DAY_MS,
  MAX_KEY_DAYS,
  MAX_PROJECT_NAME,
  MIN_KEY_DAYS,
  OWNER_CACHE_TTL_MS,
  OWNER_RETRY_AFTER_S,
  MS_PER_SECOND,
  PROJECT_DIGEST_FROM,
} from './constants.ts';

/** What a new project is called until its key's label names it. */
const DEFAULT_PROJECT_NAME = /^Project [0-9a-f]{6}$/;

/** A cached owner and when it was read, so an entry older than OWNER_CACHE_TTL_MS is read again. */
interface CachedOwner {
  /** The owning user's id. */
  owner: string;
  /** When it was read, in ms. */
  at: number;
}

/**
 * Key digest to its owner, so the chat path does not read storage every request.
 * By digest, never the raw key. Entries expire: a project's owner can change
 * (a transfer), and another replica's change reaches this one by broadcast, or
 * at the latest when the entry expires.
 */
const ownerCache = new Map<string, CachedOwner>();

/**
 * Bumped by every invalidation. A lookup that started before one does not
 * cache its answer, which may be the owner just replaced.
 */
let generation = 0;

/** The user id that owns a key, or null for env keys, the fleet token and unknown keys. Fresh hits are cached. */
export async function getKeyOwner(key) {
  if (!key || isEnvKey(key) || isFleetToken(key)) return null;
  const digest = keyDigest(key);
  const cached = ownerCache.get(digest);
  if (cached && Date.now() - cached.at < OWNER_CACHE_TTL_MS) return cached.owner;
  return lookupOwner(digest, cached);
}

/**
 * Reads a key's owner from storage and caches a hit. A failed read answers the
 * expired entry when there is one, and otherwise throws OwnerUnavailable rather
 * than null: null means "nobody owns this key", and admission treated a
 * swallowed failure that way, letting browsers and agent steps run with no plan
 * check and no one billed.
 */
async function lookupOwner(digest: string, stale?: CachedOwner) {
  const started = generation;
  const read = await ownerOfDigest(digest).then(
    (owner) => ({ owner, fresh: true }),
    (err) => ({ owner: staleOr(err, stale), fresh: false }),
  );
  // Only cache a fresh hit. Caching null would pin a key registered on another
  // instance to "no account" for the life of the process, silently falling
  // back to the server-wide OpenAI config.
  if (read.fresh && started === generation) keepFresh(digest, read.owner);
  return read.owner;
}

/**
 * Caches a fresh owner, or drops the entry when the key has none any more (deleted
 * on another replica), so a later outage never serves the owner of a deleted key.
 */
function keepFresh(digest: string, owner: string | null) {
  if (owner) ownerCache.set(digest, { owner, at: Date.now() });
  else ownerCache.delete(digest);
}

/** The expired owner when storage could not be read and there is one; otherwise the error stands. */
function staleOr(err: unknown, stale?: CachedOwner): string {
  if (!stale || !isOwnerUnavailable(err)) throw err;
  console.warn('[auth] serving an expired key owner while storage cannot be read');
  // Back off: read again in OWNER_RETRY_AFTER_S, not on every request, so an outage does not stall the chat path.
  stale.at = Date.now() - OWNER_CACHE_TTL_MS + OWNER_RETRY_AFTER_S * MS_PER_SECOND;
  return stale.owner;
}

/** The user id that owns a key digest, or null; throws OwnerUnavailable when storage cannot be read. Never cached. */
export async function ownerOfDigest(digest: string): Promise<string | null> {
  return (await ownerRow(digest))?.user_id || null;
}

/**
 * Forgets the cached owner of a project's key, here and in every lookup still in
 * flight, after the project changed hands. A project's id carries the start of
 * its key's digest, so no key is needed to find the entry.
 */
export function forgetOwner(projectId: string) {
  generation++;
  const prefix = projectId.slice(PROJECT_DIGEST_FROM);
  for (const digest of ownerCache.keys()) if (digest.startsWith(prefix)) ownerCache.delete(digest);
}

/**
 * Marks every cached owner as expired, after changes may have been missed (the
 * broadcast listener was down). Expired, not deleted: if storage is still down,
 * each lookup can serve the owner it had rather than answering 503.
 */
export function expireOwners() {
  generation++;
  for (const [digest, cached] of ownerCache) ownerCache.set(digest, { ...cached, at: 0 });
}

/** The code an owner lookup that could not reach storage answers with, for callers that tolerate it. */
export const OWNER_UNAVAILABLE = 'owner_unavailable';

/** A 503 saying the key's owner could not be read just now: worth retrying, never the same as "no owner". */
export const ownerUnavailable = () =>
  new HttpError(Status.UNAVAILABLE, 'Could not look up who owns this key just now. Try again shortly.', {
    code: OWNER_UNAVAILABLE,
    retryAfter: OWNER_RETRY_AFTER_S,
  });

/** Whether `err` is an owner lookup that could not reach storage, which some callers answer as "no owner" on purpose. */
export const isOwnerUnavailable = (err: unknown) => (err as HttpError)?.code === OWNER_UNAVAILABLE;

/**
 * Who registered a key, for naming it in product events. Unlike getKeyOwner it
 * also answers for a key listed in API_KEYS: that rule keeps an env key off a
 * person's own model settings, but the person is still who is using it.
 */
export async function registeredOwner(key) {
  return (await ownerRow(keyDigest(key)))?.user_id || null;
}

/**
 * The api_keys row for a digest (its user_id, and agent_email for a key an agent
 * made), or null. A storage failure is logged and becomes OwnerUnavailable, so
 * every reader answers a 503 rather than a bare 500 or, worse, "no owner".
 */
async function ownerRow(digest) {
  try {
    return await findKey(digest);
  } catch (e) {
    console.error('[auth] Failed to read a key’s owner:', e.message);
    throw ownerUnavailable();
  }
}

/** A key's api_keys row: digest, display prefix and project, never the key. */
const keyRow = (key) => ({
  key_hash: keyDigest(key),
  key_prefix: keyPrefix(key),
  project: projectId(key),
  created_at: new Date().toISOString(),
});

/**
 * When a new key expires, as an ISO time, or null for never. `days` is the
 * caller's choice (a whole number from MIN_KEY_DAYS to MAX_KEY_DAYS, or absent
 * for never); the operator's cap, when set, shortens it and turns never into the cap.
 */
export function keyExpiry(days?: unknown, maxDays = API_KEY_MAX_DAYS, now = Date.now()) {
  const asked = days === undefined || days === null ? null : validDays(days);
  const lifetime = maxDays === null ? asked : Math.min(asked ?? maxDays, maxDays);
  return lifetime === null ? null : new Date(now + lifetime * DAY_MS).toISOString();
}

/** A requested lifetime in days, or a 400 when it is not a whole number in range. */
function validDays(days: unknown) {
  if (Number.isInteger(days) && (days as number) >= MIN_KEY_DAYS && (days as number) <= MAX_KEY_DAYS)
    return days as number;
  throw new HttpError(
    Status.BAD_REQUEST,
    `expiresInDays must be a whole number from ${MIN_KEY_DAYS} to ${MAX_KEY_DAYS}`,
  );
}

/**
 * Stores a key's digest for a user and claims its project. `expiresAt` (from
 * keyExpiry) applies to a newly stored key only. Re-importing a key already
 * registered to the same user re-seals its project and keeps its expiry; an
 * agent's unclaimed key becomes this user's (resolving true); a key owned by
 * someone else is refused.
 */
export async function registerApiKey(key, userId, label, expiresAt: string | null = null) {
  const digest = keyDigest(key);
  const existing = userId ? await ownerRow(digest) : null;
  if (existing) return reimport(key, digest, userId, existing);
  // Claim before storing anything: a refused claim that left a row behind would
  // bring a revoked key back to life for whoever tried to import it.
  await claimNewProject(key, userId, label);
  if (userId) await insertKeyRow(key, userId, label, expiresAt);
  remember(key, digest, userId, expiresAt);
}

/** What every refused claim says, whatever the reason, so the answer does not reveal which keys exist. */
const CLAIM_REFUSED =
  'This key cannot be claimed. It may already be on an account, or it was not issued to an agent. Ask your agent for its claim_url again.';

/**
 * Claims the key in an agent's claim link for `userId`. Only a key an agent
 * minted and nobody owns yet can be claimed: a link carrying any other key
 * would otherwise plant a project whose key the link's author already holds.
 * Resolves true when newly adopted, false when `userId` already owns it (a
 * retry after a lost answer); anything else is refused, with nothing created.
 */
export async function claimAgentApiKey(key, userId): Promise<boolean> {
  const digest = keyDigest(key);
  const row = await ownerRow(digest);
  const owned = row?.user_id === userId;
  if (!owned && !isUnclaimedAgent(row)) throw new HttpError(Status.FORBIDDEN, CLAIM_REFUSED);
  if (!owned) await adoptAgentKey(digest, userId, CLAIM_REFUSED);
  // Claimed again even when already owned: a retry after a failure between the
  // two steps must still leave the project this person's.
  await claimProject(key, userId);
  remember(key, digest, userId, row.expires_at);
  return !owned;
}

/** A key this user already registered: re-seal its project under this server's secret. */
async function reimport(key, digest, userId, existing) {
  const adopted = isUnclaimedAgent(existing);
  if (adopted) await adoptAgentKey(digest, userId);
  else if (existing.user_id !== userId) throw new HttpError(Status.FORBIDDEN, 'Key cannot be imported');
  await claimProject(key, userId);
  remember(key, digest, userId, existing.expires_at);
  return adopted;
}

/** Opens the key's project and makes it `userId`'s, re-sealed under this server's secret. */
async function claimProject(key, userId) {
  await control().project(key);
  await control().store.transact(async (tx) => {
    claim(await tx.get('project', projectId(key)), key, userId);
  });
}

/** A row an agent made for itself that no person has claimed yet. */
const isUnclaimedAgent = (row) => Boolean(row?.agent_email && !row.user_id);

/**
 * Hands an agent's key to the person claiming it. Conditional on the row still
 * being unowned, so two people racing for one claim link cannot both win.
 */
async function adoptAgentKey(digest, userId, refusal = 'Key cannot be imported') {
  if (!(await claimAgentKey(digest, userId))) throw new HttpError(Status.FORBIDDEN, refusal);
  noteAgentKey(digest, false);
}

/** Mints a key for an AI agent, owned by nobody until a person imports it, and opens its project. */
export async function registerAgentKey(email: string) {
  const key = generateKey();
  await insertKeys([{ ...keyRow(key), agent_email: email, label: 'Agent' }]);
  keyCache.add(keyDigest(key));
  noteAgentKey(keyDigest(key), true);
  await control().project(key);
  return key;
}

/** Whether `key` is an agent's own key that no person has claimed: those may not run browsers this server pays for. */
export async function isUnclaimedAgentKey(key) {
  if (!key || isEnvKey(key) || isFleetToken(key)) return false;
  return isUnclaimedAgent(await ownerRow(keyDigest(key)));
}

/** Records a new key for a user; a null expiresAt is a key that never expires. */
async function insertKeyRow(key, userId, label, expiresAt) {
  const { key_hash, key_prefix, project, created_at } = keyRow(key);
  const owned = { user_id: userId, label: label || 'Default', expires_at: expiresAt };
  await insertKeys([{ key_hash, key_prefix, project, created_at, ...owned }]);
}

/** Caches the digest with its expiry, and the owner when there is one. */
function remember(key, digest, userId, expiresAt: string | null = null) {
  cacheKey(digest, expiresAt);
  if (userId) ownerCache.set(digest, { owner: userId, at: Date.now() });
}

/**
 * Claiming only works on an unowned project. Assigning unconditionally let
 * an import of someone else's key, one with a project but no api_keys row,
 * such as a key from API_KEYS, hand its browsers and the right to mint
 * credentials to whoever imported it.
 */
function claim(p, key, userId) {
  if (p.ownerUser && p.ownerUser !== userId) throw new HttpError(Status.FORBIDDEN, 'Key belongs to another account');
  p.ownerUser = userId;
  // Re-seal under this server's secret, which is what makes "add the original key" repair an unreadable project.
  p.key = sealText(`control:${p.id}`, key);
}

/** Opens the key's project and, for a user's key, claims it and names it after the label. */
async function claimNewProject(key, userId, label) {
  const project = await control().project(key);
  if (!userId) return;
  await control().store.transact(async (tx) => {
    const p = await tx.get('project', project.id);
    claim(p, key, userId);
    // A new project takes its key's label as its name, so every view calls it the same thing.
    if (label && DEFAULT_PROJECT_NAME.test(p.name)) p.name = String(label).slice(0, MAX_PROJECT_NAME);
  });
}

/**
 * Key metadata, never a key. `id` is the digest, the handle the console uses to
 * delete one, and `project` is what a project is opened with, via
 * POST /auth/projects/:id/access, which mints a scoped, expiring credential.
 */
export async function listApiKeys(userId) {
  return (await keysOf(userId)).map(listed);
}

/** A key row as the console lists it: the digest as its id, never the key; expires_at null is never. */
const listed = ({ key_hash, key_prefix, project, label, created_at, last_used_at, expires_at }: Row) => ({
  ...{ id: key_hash, prefix: key_prefix, project, label, created_at, last_used_at, expires_at: expires_at ?? null },
});

/** Who is told a key was revoked, with its digest: the browser socket and the CDP gateway, which end what it holds open. */
const revokedListeners = new Set<(digest: string) => void>();

/** Subscribes to key revocations; `listener` gets the revoked key's digest and must end what that key holds open. */
export function onKeyRevoked(listener: (digest: string) => void) {
  revokedListeners.add(listener);
}

/** Tells every listener a key is revoked; one that throws is logged and does not stop the rest. */
function announceRevoked(digest: string) {
  for (const listener of revokedListeners)
    try {
      listener(digest);
    } catch (e) {
      console.error('[auth] closing a revoked key’s connections failed:', e.message);
    }
}

/**
 * By digest: the server has no way to look a key up by its plaintext any more.
 * The key's live browser sockets and gateway sessions on this replica end at
 * once; a replica that holds others refuses them when they reconnect.
 */
export async function deleteApiKey(id, userId) {
  if (!(await deleteKey(id, userId))) throw new HttpError(Status.NOT_FOUND, 'Key not found');
  uncacheKey(id);
  generation++; // a lookup in flight must not cache the deleted key's owner again
  ownerCache.delete(id);
  announceRevoked(id);
}

/** Records when a key was last used; failures are logged, never thrown. */
export async function touchApiKey(key) {
  try {
    await touchKey(keyDigest(key));
  } catch (e) {
    console.error('[auth] touchApiKey failed:', e.message);
  }
}

/** Mints `count` new unowned API keys, stores their digests and creates a project for each. Returns the plaintext keys. */
export async function provisionKeys(count) {
  const keys = [];
  for (let i = 0; i < count; i++) keys.push(generateKey());
  if (keys.length > 0) await insertKeys(keys.map(keyRow));
  for (const key of keys) {
    keyCache.add(keyDigest(key));
    await control().project(key);
  }
  return keys;
}
