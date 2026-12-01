/** Hourly ceilings on the governed browsers assistant replies start, per contact and per project. */
import { count } from './admission.ts';
import { LOOKUP_WINDOW_MS, CONTACT_LOOKUPS_PER_HOUR, PROJECT_LOOKUPS_PER_HOUR } from './constants.ts';

/** What a refused lookup reports; the reply then says the page could not be checked live. */
const LIMIT = { reason: 'Assistant browsing limit reached. Try again later.', window: LOOKUP_WINDOW_MS };

/**
 * Count one browser against the turn's contact and project before it is provisioned. A reply may start up to six
 * browsers, so without this one contact sending messages back to back could spend the builder's whole hourly
 * sandbox quota and block lookups for everyone else.
 */
export function admitLookup(store, turn, now = Date.now()) {
  return store.transact(async (tx) => {
    await count(tx, turn.project, 'browse/project/' + turn.project, PROJECT_LOOKUPS_PER_HOUR, now, LIMIT);
    await count(tx, turn.project, 'browse/contact/' + turn.identity, CONTACT_LOOKUPS_PER_HOUR, now, LIMIT);
  });
}
