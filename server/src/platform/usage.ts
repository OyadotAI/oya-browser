/**
 * Per-key usage accounting.
 *
 * Aggregated in memory and flushed on an interval, never a write per event,
 * at 1k-5k browsers a durable row per command would be tens of thousands of
 * inserts a second. Counters are bucketed by UTC hour, which is the grain
 * billing and quotas actually need.
 *
 * This is the keyed counterpart to metrics.js: same events, but sliced by
 * api key instead of aggregated across the fleet.
 */

import { getConnection, USAGE_FIELDS } from './storage/index.ts';
import { fingerprint, keyHash } from './audit.ts';
import {
  DEFAULT_USAGE_FLUSH_MS,
  MS_PER_HOUR,
  MS_PER_SECOND,
  OWNER_REFRESH_BATCH,
  USAGE_ACTOR_CHARS,
} from './constants.ts';

/** Every counter a key accumulates per hour; anything else passed to record() is ignored. */
export const FIELDS = USAGE_FIELDS;

/** The start of d's UTC hour, as an ISO string: the bucket key. */
const hourOf = (d = new Date()) =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours())).toISOString();

/**
 * Keyed by key fingerprint, never by the key. These rows are persisted, and a
 * metering table is no place to keep a working bearer credential, audit.js
 * has recorded actors this way from the start.
 */
/** fingerprint -> { hour, counters } for the current bucket. */
const buckets = new Map();
/** fingerprint -> Map<browserId, connectedAtMs>, for browser_seconds. */
const live = new Map();
/** Browser ids this server runs, whose time is also booked as cloud_seconds. */
const cloud = new Set();
/** Who a key's billed counters are booked to, and when that was last read. */
interface Owner {
  /** The owning user's id. */
  userId: string;
  /** The key's full digest, to read its owner again without the key. */
  digest: string;
  /** When the owner was learned, in ms. */
  at: number;
  /** When the key last spent anything, or was admitted, in ms: an owner idle a whole hour is dropped. */
  used: number;
}

/**
 * fingerprint -> the key's owner, learned when billing admits it and read again
 * once older than `ownerTtl`, so a project that changed hands is booked to its
 * new owner without a restart.
 */
const owners = new Map<string, Owner>();
/** Reads a key digest's owner (null for none), injected by the composition root; platform cannot import auth. */
let resolveOwner: ((digest: string) => Promise<string | null>) | null = null;
/** How old an owner may be before the next flush reads it again. */
let ownerTtl = Infinity;
/** [fingerprint, bucket] of ended hours whose last counts are not stored yet; the next flush writes them. */
let retired = [];
/** The counters a plan is priced on: each is also added to the owner's own row, which outlives any one key. */
const BILLED = ['cloud_seconds', 'residential_proxy_bytes', 'hosted_llm_microusd', 'agent_steps'];
let dirty = false;

/** The usage row that sums every key a person owns: `u:<user id>`, never a key fingerprint. */
export const personRow = (userId: string) => `u:${userId}`;

/** Books this key's billed counters to `userId` from now on, so their plan sees them whichever key spent them. */
export function billTo(apiKey, userId) {
  const now = Date.now();
  if (apiKey && userId) owners.set(fingerprint(apiKey), { userId, digest: keyHash(apiKey), at: now, used: now });
}

/** Installs how owners are read again, and after how long, from the composition root. */
export function setOwnerResolver(resolve: (digest: string) => Promise<string | null>, ttlMs: number) {
  resolveOwner = resolve;
  ownerTtl = ttlMs;
}

/**
 * Marks a project's key owner as out of date and reads it again now, after the
 * project changed hands. Its counters stay booked to the old owner until the
 * new one is read, rather than to no one.
 */
export function forgetOwner(projectId: string) {
  const prefix = projectId.slice('prj_'.length);
  // A new object, not a changed one: a read already in flight for the old one must not write it back.
  for (const [id, owner] of owners) if (owner.digest.startsWith(prefix)) owners.set(id, { ...owner, at: 0 });
  void refreshOwners();
}

/** Reads again every owner older than `ownerTtl`; one that cannot be read keeps its old owner until the next try. */
export function refreshOwners(): Promise<void> {
  if (refreshing) return (again ??= refreshing.then(nextRound, nextRound));
  refreshing = refreshDue().finally(() => (refreshing = null));
  return refreshing;
}

/** Starts the round asked for while the last one ran, whether that one finished or failed. */
const nextRound = () => ((again = null), refreshOwners());

/** The round in flight, so a slow database never has two overlapping. */
let refreshing: Promise<void> | null = null;
/** One more round, asked for while one ran: an owner marked out of date mid-round is read in it, not at the next flush. */
let again: Promise<void> | null = null;

/**
 * One round: owners of keys idle a whole hour, with no browser open, are dropped
 * (admission learns them again), and the active ones that are due are read a few at a time, so the
 * round never takes the whole pool from requests.
 */
async function refreshDue() {
  if (!resolveOwner) return;
  const now = Date.now();
  for (const [id, owner] of owners) if (idle(id, owner, now)) owners.delete(id);
  const due = [...owners].filter(([, owner]) => now - owner.at >= ownerTtl);
  for (let i = 0; i < due.length; i += OWNER_REFRESH_BATCH)
    await Promise.all(due.slice(i, i + OWNER_REFRESH_BATCH).map(([id, owner]) => refreshOwner(id, owner)));
}

/**
 * Whether a key's owner can be dropped. Not while it has a browser open (its next
 * settle books seconds), and not within an hour of its last use: an agent run
 * admitted once keeps recording steps, and every one of them must reach the owner.
 */
const idle = (id: string, owner: Owner, now: number) => now - owner.used >= MS_PER_HOUR && !live.get(id)?.size;

/** Reads one key's owner again: a new owner replaces it, no owner drops it, a failed read leaves it. */
async function refreshOwner(id: string, owner: Owner) {
  const userId = await resolveOwner(owner.digest).catch(() => undefined);
  // billTo may have written a newer answer while this one was being read.
  if (userId === undefined || owners.get(id) !== owner) return;
  if (userId) owners.set(id, { ...owner, userId, at: Date.now() });
  else owners.delete(id);
}

/** Drops these fingerprints' counters, so a flush never writes back usage rows of an erased project. */
export function forget(ids: Set<string>) {
  for (const id of ids) {
    for (const browserId of live.get(id)?.keys() || []) cloud.delete(browserId);
    live.delete(id);
    buckets.delete(id);
    owners.delete(id);
  }
  retired = retired.filter(([id]) => !ids.has(id));
}

/** This fingerprint's bucket for the current hour, started fresh when the hour has rolled over. */
function bucket(id) {
  const hour = hourOf();
  let b = buckets.get(id);
  // `<`, not `!==`: a clock stepped back keeps counting into the newer bucket instead of retiring it twice.
  if (!b || b.hour < hour) {
    if (b) retired.push([id, b]);
    b = { hour, counters: Object.fromEntries(FIELDS.map((f) => [f, 0])) };
    buckets.set(id, b);
  }
  return b;
}

/** Adds n to a counter by fingerprint, ignoring unknown fields and non-numbers. */
function recordId(id, field, n) {
  if (!id || !FIELDS.includes(field) || !Number.isFinite(n)) return;
  bucket(id).counters[field] += n;
  dirty = true;
  const owner = owners.get(id);
  if (owner) owner.used = Date.now();
  if (owner && BILLED.includes(field)) bucket(personRow(owner.userId)).counters[field] += n;
}

/** Add to a counter for this key's current hour. */
export function record(apiKey, field, n = 1) {
  if (!apiKey) return;
  recordId(fingerprint(apiKey), field, n);
}

/** Starts the browser_seconds clock for a browser and counts it as started; `inCloud` when this server runs it. */
export function browserConnected(apiKey, browserId, inCloud = false) {
  if (!apiKey || !browserId) return;
  const id = fingerprint(apiKey);
  if (inCloud) cloud.add(browserId);
  if (!live.has(id)) live.set(id, new Map());
  live.get(id).set(browserId, Date.now());
  recordId(id, 'browsers_started', 1);
}

/** Stops a browser's clock and books the seconds since it was last settled. */
export function browserDisconnected(apiKey, browserId) {
  if (!apiKey) return;
  const id = fingerprint(apiKey);
  const started = live.get(id)?.get(browserId);
  if (started === undefined) return;
  live.get(id).delete(browserId);
  bookSeconds(id, browserId, Math.round((Date.now() - started) / MS_PER_SECOND));
  cloud.delete(browserId);
}

/** Books a browser's seconds, and again as cloud_seconds when this server runs it. */
function bookSeconds(id, browserId, seconds) {
  recordId(id, 'browser_seconds', seconds);
  if (cloud.has(browserId)) recordId(id, 'cloud_seconds', seconds);
}

/**
 * Browser-seconds for connections still open, so a long-lived browser is
 * accounted for before it disconnects rather than landing in one lump.
 */
function settleOpenBrowsers() {
  const now = Date.now();
  for (const [key, browsers] of live) settleBrowsers(key, browsers, now);
}

/** Book one key's open browsers up to now and restart their clocks. */
function settleBrowsers(key, browsers, now) {
  for (const [id, since] of browsers) {
    const seconds = Math.round((now - since) / MS_PER_SECOND);
    if (seconds <= 0) continue;
    bookSeconds(key, id, seconds);
    browsers.set(id, now);
  }
}

/** Current hour's counters for one key. */
export function current(apiKey) {
  const id = fingerprint(apiKey);
  const hour = hourOf();
  // A bucket only rolls over on its next write, and a key blocked by an hourly quota writes
  // nothing, so an earlier hour's counters must read as zero here or the block never lifts.
  const b = buckets.get(id)?.hour === hour ? buckets.get(id) : null;
  const openBrowsers = live.get(id)?.size || 0;
  return { hour, openBrowsers, ...(b?.counters || Object.fromEntries(FIELDS.map((f) => [f, 0]))) };
}

/** The current hour's counters for a person's own row, including what is not written yet; zeros when there are none. */
export function currentForPerson(userId: string) {
  const b = buckets.get(personRow(userId));
  const counters = b?.hour === hourOf() ? b.counters : Object.fromEntries(FIELDS.map((f) => [f, 0]));
  return { hour: hourOf(), counters };
}

/** Every key with activity this hour. */
export function snapshot() {
  return [...buckets.entries()].map(([id, b]) => ({
    actor: id.slice(0, USAGE_ACTOR_CHARS),
    hour: b.hour,
    openBrowsers: live.get(id)?.size || 0,
    ...b.counters,
  }));
}

/** Durable history for one key, newest hour first; the live bucket alone when storage cannot be read. */
export async function history(apiKey, { hours = 24 } = {}) {
  const since = new Date(Date.now() - hours * MS_PER_HOUR).toISOString();
  try {
    const where = { api_key: fingerprint(apiKey), hour: { gte: since } };
    return { source: 'database', rows: await getConnection().select('usage', where, { order: ['hour', 'desc'] }) };
  } catch (e) {
    return { source: 'memory', rows: [current(apiKey)], error: e.message };
  }
}

/**
 * Writes every bucket to the usage table. Counters live in memory and are
 * rewritten whole each flush, so a failed write loses nothing: it stays dirty
 * and the next flush carries it.
 */
async function flush() {
  settleOpenBrowsers();
  if (!dirty) return;
  dirty = false;
  // An ended hour whose id has no bucket was erased since: forget() drops the bucket, never the retired entry.
  const ended = retired.filter(([id]) => buckets.has(id));
  retired = [];
  const rows = usageRows(ended);
  if (rows.length) await getConnection().upsert('usage', rows, { update: true }).catch(keepDirty(ended));
}

/** A failed write leaves the counters, and the ended hours it carried, for the next flush, and says so. */
const keepDirty = (ended) => (e) => {
  dirty = true;
  retired = ended.concat(retired);
  console.error(`[usage] write failed (${e.message}); the next flush retries it`);
};

/** One row per key bucket, ended hours first, stamped with the time of this flush. */
function usageRows(ended) {
  return [...ended, ...buckets.entries()].map(([id, b]) => ({
    api_key: id,
    hour: b.hour,
    ...b.counters,
    updated_at: new Date().toISOString(),
  }));
}

/**
 * Reload the current hour so a restart mid-hour continues the bucket instead
 * of resetting it, which would otherwise let a quota be evaded by a restart.
 */
export async function restore() {
  const rows = await getConnection().select('usage', { hour: hourOf() });
  // hourOf(), not row.hour: the bucket compares by string, whatever format storage hands back.
  for (const row of rows) buckets.set(row.api_key, { hour: hourOf(), counters: countersFrom(row) });
  if (rows.length) console.log(`[usage] restored ${rows.length} key buckets for the current hour`);
}

/** A stored row's counters, with anything missing or non-numeric as zero. */
function countersFrom(row) {
  return Object.fromEntries(FIELDS.map((f) => [f, Number(row[f]) || 0]));
}

/** How often counters are flushed: OYA_USAGE_FLUSH_MS, or the default. */
const FLUSH_INTERVAL = Number(process.env.OYA_USAGE_FLUSH_MS) || DEFAULT_USAGE_FLUSH_MS;
// Owners are read again alongside the flush, never ahead of it: a slow read must not hold counters back.
const timer = setInterval(() => {
  void refreshOwners().catch(() => {});
  flush().catch(() => {});
}, FLUSH_INTERVAL);
timer.unref?.();

/** Stops the flush timer and writes out what is left, for shutdown. */
export async function drain() {
  clearInterval(timer);
  await flush();
}

/** Test hook. */
export function reset() {
  buckets.clear();
  live.clear();
  cloud.clear();
  owners.clear();
  resolveOwner = null;
  ownerTtl = Infinity;
  retired = [];
  dirty = false;
}
