/** Bound editor traffic independently while allowing a finite queue of already-admitted live contacts. */
import { HttpError } from '../../../platform/errors.ts';
import { Status } from '../../../platform/http-status.ts';
import { ACTIVE_CONTACTS } from '../constants.ts';
import { PROGRAM_LIMIT as limit } from './constants.ts';
const editors = new Set<string>();
const workers = slots(limit.workers);
const observers = slots(limit.concurrentObservers);
/** Reject extra authoring requests for a project before compiling or executing a draft. */
export async function authoring<T>(project: string, work: () => Promise<T>): Promise<T> {
  if (editors.has(project) || editors.size >= limit.authors) throw busy();
  editors.add(project);
  try {
    return await work();
  } finally {
    editors.delete(project);
  }
}
/** Shared worker limits also apply to background observers. */
export const { acquire, release } = workers;
/** An observer burst can occupy only one shared worker or shared wait-list slot. */
export async function observing(signal, work) {
  await observers.acquire(signal);
  try {
    return await work();
  } finally {
    observers.release();
  }
}
/** Maintain independent bounded waiting lists with the same cancellation semantics. */
function slots(max) {
  const pool = { running: 0, max, waiting: [] as (() => void)[] };
  return { acquire: (signal?: AbortSignal) => enter(pool, signal), release: () => leave(pool) };
}
/** Prioritize admitted operations and cancel bounded waiting calls on their deadline. */
function enter(pool, signal) {
  signal?.throwIfAborted();
  if (pool.running < pool.max) {
    pool.running++;
    return Promise.resolve();
  }
  if (pool.waiting.length >= ACTIVE_CONTACTS + limit.authors) throw busy();
  return new Promise<void>((resolve, reject) => enqueue(pool.waiting, resolve, reject, signal));
}
/** Transfer an occupied slot directly to the oldest pending operation. */
function leave(pool) {
  const next = pool.waiting.shift();
  if (next) next();
  else pool.running--;
}
/** Let editors retry transient saturation independently of validation failures. */
const busy = () => new HttpError(Status.TOO_MANY_REQUESTS, 'Assistant functions are busy. Try again.');

/** Remove a timed-out caller from the queue before it can receive a worker slot. */
function enqueue(waiting, resolve, reject, signal) {
  const cancel = () => {
    remove(waiting, grant);
    reject(signal.reason);
  };
  const grant = () => settle(signal, cancel, resolve);
  signal?.addEventListener('abort', cancel, { once: true });
  waiting.push(grant);
}

/** A cancelled waiter no longer counts against the bounded queue. */
function remove(waiting, grant) {
  const i = waiting.indexOf(grant);
  if (i !== -1) waiting.splice(i, 1);
}

/** Detach cancellation before handing the slot to its new owner. */
function settle(signal, cancel, resolve) {
  signal?.removeEventListener('abort', cancel);
  resolve();
}
