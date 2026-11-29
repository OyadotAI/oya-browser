/** Fixed Composio v3.1 adapter for consent, account verification and a read of the next calendar event. */
import { Status } from '../../../platform/http-status.ts';
import { CALENDAR_TITLE_CHARS, CALENDAR_DAYS, CALENDAR_HORIZON_MS, COMPOSIO_TIMEOUT_MS } from '../constants.ts';
const BASE = 'https://backend.composio.dev/api/v3.1';
/** Credentials stay at the API boundary; only the configured public origin enters an invitation. */
export function calendarConfig() {
  const origin = URL.parse(process.env.OYA_ASSISTANTS_PUBLIC_URL || '');
  if (origin?.protocol !== 'https:' || origin.username || origin.password) return null;
  const key = process.env.COMPOSIO_API_KEY;
  const auth = process.env.COMPOSIO_GOOGLECALENDAR_AUTH_CONFIG_ID;
  return key && auth ? { key, auth, origin: origin.origin } : null;
}
/** Bound network waits and never forward the secret through a redirect. */
async function call(path, body?, method = body ? 'POST' : 'GET') {
  const key = process.env.COMPOSIO_API_KEY;
  if (!key) throw Error('Calendar is unavailable');
  const headers = { 'x-api-key': key, 'content-type': 'application/json' };
  const res = await request(path, headers, body, method);
  if (res.status === Status.NOT_FOUND || res.status === Status.GONE) return null;
  if (!res.ok) throw Error('Calendar service is unavailable');
  return res.status === Status.NO_CONTENT ? {} : res.json();
}
/** Bound each fixed-destination provider request. */
function request(path, headers, body, method) {
  return fetch(BASE + path, {
    method,
    headers,
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(COMPOSIO_TIMEOUT_MS),
  });
}
/** Only a private Composio account created for the original sender may authorize a read. */
async function active(row) {
  const account = await call('/connected_accounts/' + encodeURIComponent(row.account));
  return !!account && account.id === row.account && account.user_id === row.user && authorized(account);
}
/** Account metadata must match the scope configured for this connector. */
function authorized(account) {
  const sameConfig = account.auth_config?.id === calendarConfig()?.auth;
  const privateCalendar = account.toolkit?.slug === 'googlecalendar' && account.experimental?.account_type !== 'SHARED';
  const enabled = !account.is_disabled && !account.auth_config?.is_disabled;
  return sameConfig && privateCalendar && enabled && account.status === 'ACTIVE';
}
/** A per-account redirect goes to Composio Connect, never a URL supplied by a contact. */
async function link(id, callback) {
  const r = await call('/connected_accounts/link', {
    auth_config_id: calendarConfig()?.auth,
    user_id: id,
    callback_url: callback,
    experimental: { account_type: 'PRIVATE' },
  });
  return checkedLink(r);
}
/** Restrict link redirects to the Composio Connect origin. */
function checkedLink(r) {
  const url = URL.parse(r?.redirect_url);
  if (!r?.connected_account_id || url?.origin !== 'https://connect.composio.dev')
    throw Error('Calendar link unavailable');
  return { account: r.connected_account_id, url: url.href };
}
/** The only proxied operation reads one event from this contact's primary calendar. */
async function next(row) {
  const parameters = queryParameters();
  const endpoint = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
  const account = { connected_account_id: row.account, user_id: row.user };
  const r = await call('/tools/execute/proxy', { ...account, endpoint, method: 'GET', parameters });
  if (r?.status === Status.UNAUTHORIZED) return null;
  if (r?.status !== Status.OK || !Array.isArray(r.data?.items)) throw Error('Calendar read failed');
  const event = r.data.items[0];
  return event ? eventText(event, r.data.timeZone) : 'You have no events in the next ' + CALENDAR_DAYS + ' days.';
}
const EVENT_FIELDS = {
  singleEvents: 'true',
  orderBy: 'startTime',
  maxResults: '1',
  fields: 'timeZone,items(summary,start)',
};
/** A bounded read, ordered by start time, on Google's single primary calendar. */
function queryParameters() {
  const now = Date.now();
  const timeMin = new Date(now).toISOString(),
    timeMax = new Date(now + CALENDAR_HORIZON_MS).toISOString();
  const params = { timeMin, timeMax, ...EVENT_FIELDS };
  return Object.entries(params).map(([name, value]) => ({ type: 'query', name, value }));
}
const TIME_FORMAT: Intl.DateTimeFormatOptions = {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
};
/** Return only the title and local start, never invitees, links or a private event description. */
function eventText(event, zone) {
  const title = String(event.summary || 'Untitled event').slice(0, CALENDAR_TITLE_CHARS);
  if (event.start?.date) return title + ' · ' + event.start.date + ' (all day)';
  const timeZone = event.start?.timeZone || zone || 'UTC';
  const time = new Intl.DateTimeFormat('en', { ...TIME_FORMAT, timeZone }).format(new Date(event.start.dateTime));
  return title + ' · ' + time;
}
/** Provider revocation is idempotent when the account is already gone. */
const revoke = (account) => call('/connected_accounts/' + encodeURIComponent(account) + '/revoke', undefined, 'POST');
/** Find an account created just before a crash using its unique per-attempt provider identity. */
async function revokeUser(user) {
  const query = new URLSearchParams({ user_ids: user, toolkit_slugs: 'googlecalendar', account_type: 'PRIVATE' });
  const result = await call('/connected_accounts?' + query);
  if (!Array.isArray(result?.items)) throw Error('Account reconciliation unavailable');
  for (const account of result.items)
    if (account.user_id === user && account.toolkit?.slug === 'googlecalendar') await revoke(account.id);
}
/** The only external calendar operations exposed by the server. */
export const composio = { link, active, next, revoke, revokeUser };
