/**
 * When a project changes owner, every replica must stop booking its key to the
 * old owner and stop admitting it on the old owner's plan. This drops what this
 * replica cached at once, and tells the others over Postgres NOTIFY. NOTIFY is
 * lossy (a replica whose listener is down misses it), so the caches also expire
 * on their own (OWNER_CACHE_TTL_MS): the broadcast makes the change fast, the
 * expiry makes it certain. SQLite runs one process, so there is no one to tell.
 */
import { expireOwners, forgetOwner } from '../modules/auth/service.ts';
import * as usage from '../platform/usage.ts';
import { OWNER_CHANNEL, listen, signal, storageConfig } from '../platform/storage/index.ts';
import { container } from './container.ts';
import { OWNER_LISTEN_RETRY_MS } from './constants.ts';

/** Drops every cached answer about a project's owner, here and, through Postgres, on every other replica. */
export async function ownerChanged(projectId: string) {
  forgetHere(projectId);
  const url = postgresUrl();
  if (url) await signal(url, OWNER_CHANNEL, projectId).catch(broadcastFailed);
}

/** Drops this replica's cached owner, booked owner and paid flag for the project's key. */
function forgetHere(projectId: string) {
  forgetOwner(projectId);
  usage.forgetOwner(projectId);
  container.billing.entitlements.forgetPaid(projectId);
}

/** A broadcast that failed is logged: the other replicas still catch up when their entries expire. */
function broadcastFailed(err: Error) {
  console.error('[owners] could not tell other replicas an owner changed:', err.message);
}

/** The Postgres URL when storage is Postgres, else null: SQLite has no other replicas. */
function postgresUrl(): string | null {
  const db = storageConfig();
  return db.kind === 'postgres' && db.databaseUrl ? db.databaseUrl : null;
}

/** This replica's listener while it has one (or is opening one). */
let listening: Promise<unknown> | undefined;
/** The timer that opens the listener again after it is lost. */
let timer: NodeJS.Timeout | undefined;

/** Listens for other replicas' owner changes, and keeps listening: a lost listener is opened again on a timer. */
export function startOwnerChanges() {
  ensureListening();
  timer ??= setInterval(ensureListening, OWNER_LISTEN_RETRY_MS);
  timer.unref?.();
}

/**
 * Opens the listener unless one is open; a failure leaves it for the next tick.
 * Once it is open, every cached owner is read again: changes broadcast while it
 * was down were lost, so they are caught now rather than when each entry expires.
 */
function ensureListening() {
  const url = postgresUrl();
  if (listening || !url) return;
  const lost = () => {
    if (listening === pending) listening = undefined;
  };
  const pending = listen(url, OWNER_CHANNEL, forgetHere, lost);
  listening = pending;
  pending.then(resync, lost);
}

/** A project id prefix every project shares, so usage's per-project forget marks every entry. */
const EVERY_PROJECT = 'prj_';

/**
 * Marks every cached and booked owner to be read again. Expired, not dropped, so
 * a storage outage that took the listener down still serves the last known owner.
 * The paid flags are kept: dropping them would cut the proxy off every running
 * browser, and each is learned again at its key's next admission.
 */
function resync() {
  expireOwners();
  usage.forgetOwner(EVERY_PROJECT);
}

/** Stops listening, for shutdown and tests. */
export async function stopOwnerChanges() {
  if (timer) clearInterval(timer);
  timer = undefined;
  const close = (await listening?.catch(() => undefined)) as (() => Promise<void>) | undefined;
  listening = undefined;
  await close?.();
}
