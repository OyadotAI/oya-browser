/** Discover native Composio apps without exposing the provider key or its project-private toolkits. */
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import { privateApps } from './calendar/apps.ts';
import { calendarConfig } from './calendar/provider.ts';
import { COMPOSIO_TIMEOUT_MS } from './constants.ts';
const MAX_QUERY = 120,
  MAX_CURSOR = 1024,
  PAGE_SIZE = 40;
/** Only integrations with implemented contact actions can be enabled. */
export const connectionActions = {
  ...Object.fromEntries(
    Object.entries(privateApps).map(([slug, { name, action, hint }]) => [slug, { name, action, command: hint }]),
  ),
  googlecalendar: { name: 'Google Calendar', action: 'Read next event' },
  hackernews: { name: 'Hacker News', action: 'Read latest stories' },
};
/** Each app checks the credentials its own action requires. */
const ready = (slug) => (slug === 'hackernews' ? !!process.env.COMPOSIO_API_KEY : !!calendarConfig(slug));
/** Bound user-supplied filters before constructing the fixed provider URL. */
function filter(value, max) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > max)
    throw new HttpError(Status.BAD_REQUEST, 'Invalid catalog filter.');
  return value;
}
/** List executable actions independently of the provider's larger discovery catalog. */
export function actionableCatalog(query) {
  const search = filter(query.search, MAX_QUERY).trim().toLowerCase();
  const cursor = filter(query.cursor, MAX_CURSOR);
  const matches = Object.entries(connectionActions)
    .map(([slug, app]) => ({ slug, ...app, configured: ready(slug) }))
    .filter((app) => [app.name, app.slug, app.action].some((s) => s.toLowerCase().includes(search)));
  return actionPage(matches, cursor);
}
/** Apply the continuation token only to matching executable connections. */
function actionPage(matches, cursor) {
  const start = cursor ? matches.findIndex((app) => app.slug === cursor) + 1 : 0;
  if (cursor && !start) throw new HttpError(Status.BAD_REQUEST, 'Invalid connection cursor.');
  const apps = matches.slice(start, start + PAGE_SIZE);
  return { apps, nextCursor: start + apps.length < matches.length ? apps.at(-1).slug : null };
}
/** Search at the provider so matches include apps beyond previously loaded pages. */
export async function catalog(query, request = fetch, key = process.env.COMPOSIO_API_KEY) {
  const params = new URLSearchParams({ type: 'native', sort_by: 'alphabetically', limit: String(PAGE_SIZE) });
  for (const [name, max] of Object.entries({ search: MAX_QUERY, cursor: MAX_CURSOR })) {
    const value = filter(query[name], max);
    if (value) params.set(name, value);
  }
  if (!key) throw new HttpError(Status.UNAVAILABLE, 'Set the server Composio API key to load apps.');
  return catalogPage(params, key, request);
}
/** Publish a bounded page of app names and executable action metadata only. */
async function catalogPage(params, key, request) {
  try {
    const res = await providerPage(params, key, request);
    if (!res.ok) throw Error();
    const data = await res.json();
    return { apps: nativeApps(data.items), nextCursor: filter(data.next_cursor ?? '', MAX_CURSOR) || null };
  } catch {
    throw new HttpError(Status.BAD_GATEWAY, 'Couldn’t load apps from Composio.');
  }
}

/** Keep requests pinned to the provider under a deadline. */
function providerPage(params, key, request) {
  return request('https://backend.composio.dev/api/v3.1/toolkits?' + params, {
    headers: { 'x-api-key': key },
    redirect: 'error',
    signal: AbortSignal.timeout(COMPOSIO_TIMEOUT_MS),
  });
}
/** Project-private toolkit metadata never enters the dashboard. */
function nativeApps(items) {
  return items
    .slice(0, PAGE_SIZE)
    .filter((app) => app.type !== 'custom' && typeof app.slug === 'string' && typeof app.name === 'string')
    .map(({ slug, name }) => ({
      slug,
      name,
      action: Object.hasOwn(connectionActions, slug) ? connectionActions[slug].action : null,
    }));
}
