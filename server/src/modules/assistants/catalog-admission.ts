/** Share catalog concurrency and project rate limits across API replicas without holding database locks during fetch. */
import { randomUUID } from 'node:crypto';
import { control } from '../control/service.ts';
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import { count } from './admission.ts';
import { COMPOSIO_TIMEOUT_MS, CATALOG_CONCURRENT, CATALOG_PER_WINDOW } from './constants.ts';
const ID = 'native-composio-catalog';
const KIND = 'assistant_catalog_slot';
/** Only admission and release transact; provider calls stay outside retryable transactions. */
export async function admittedCatalog<T>(project: string, work: () => Promise<T>) {
  const token = randomUUID(),
    store = control().store;
  await store.transact((tx) => reserve(tx, project, token));
  try {
    return await work();
  } finally {
    await store.transact((tx) => release(tx, token));
  }
}
/** Reclaim slots after a process dies, and serialize all replicas on the fixed provider resource. */
async function live(tx, now) {
  await tx.lock(KIND, ID);
  const existing = await tx.get(KIND, ID);
  return (existing?.slots ?? []).filter((s) => s.until > now);
}
/** What a project over its app-search allowance is told. */
const SEARCH_LIMIT = { reason: 'App search limit reached. Try again later.' };
/** A project cannot monopolize the provider or search indefinitely across replicas. */
async function reserve(tx, project, token) {
  const now = Date.now();
  const slots = await live(tx, now);
  if (slots.length >= CATALOG_CONCURRENT || slots.some((s) => s.project === project))
    throw new HttpError(Status.TOO_MANY_REQUESTS, 'App catalog busy. Retry shortly.');
  await count(tx, project, 'catalog/' + project, CATALOG_PER_WINDOW, now, SEARCH_LIMIT);
  slots.push({ token, project, until: now + COMPOSIO_TIMEOUT_MS });
  tx.put(KIND, ID, { id: ID, slots });
}
/** A late response cannot release a newer request's reservation. */
async function release(tx, token) {
  const slots = await live(tx, Date.now());
  tx.put(KIND, ID, { id: ID, slots: slots.filter((s) => s.token !== token) });
}
