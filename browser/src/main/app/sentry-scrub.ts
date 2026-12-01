/**
 * What leaves the desktop in an error report, and what never does. A copy of the server's rules
 * (server/src/platform/sentry.ts): the browser cannot import the server. Error text here can quote a page or an
 * agent, and nothing marks which text came from where, so keys and emails are replaced and every free-text field is
 * cut short. Console breadcrumbs never leave, and neither do the request or any URL a context carries: a URL is a
 * browsing history.
 */
import type { ErrorEvent } from '@sentry/electron/main';
import { SECRET_MIN_CHARS, REPORT_TEXT_MAX_CHARS } from './constants.ts';

/** An API key, bearer token or similar inside free text: a long unbroken base64url run. */
const KEYISH = new RegExp(`[A-Za-z0-9_-]{${SECRET_MIN_CHARS},}`, 'g');
/** An email address inside free text. */
const EMAIL = /[^\s@<>"'()[\]]+@[^\s@<>"'()[\]]+\.[A-Za-z]{2,}/g;
/** An address inside free text: a site the person visited. */
const ADDRESS = /\b(?:https?|wss?|file):\/\/\S+/gi;
/** The person's home folder inside a path (`C:\\Users\\<name>`, `/Users/<name>`, `/home/<name>`): it names them. */
const HOME = /(?:[A-Za-z]:[\\/]Users|\/Users|\/home)[\\/][^\\/\s'"]+/g;
/** Placeholder for the home folder in a path, which keeps the rest of the path readable. */
const HOME_FOLDER = '~';
/** Native crashes of these processes are not sent: their memory holds pages, cookies and what was typed. */
const PRIVATE_PROCESSES = /renderer|utility|network|gpu/i;
/** Placeholder for a value that was removed. */
const REDACTED = '[redacted]';
/** Breadcrumb categories never sent: console lines echo whatever was logged; navigation is history. */
const DROPPED_CRUMBS = new Set(['console', 'navigation', 'electron', 'http', 'fetch', 'xhr']);

/** Free text with addresses, home folders, key-shaped runs and emails replaced, then cut short. */
export const clean = (text?: string): string | undefined =>
  text
    ?.replace(ADDRESS, REDACTED)
    .replace(HOME, HOME_FOLDER)
    .replace(KEYISH, REDACTED)
    .replace(EMAIL, REDACTED)
    .slice(0, REPORT_TEXT_MAX_CHARS);

/**
 * Whether an event may leave at all. A native crash of a web page's renderer, the network process or the GPU comes
 * with a memory dump of that process, and its memory is the person's browsing: those stay home. The shell's own
 * renderer is named 'shell' (main/app/sentry.ts), so its crashes still report.
 */
export const mayLeave = (event: ErrorEvent): boolean =>
  !(event.platform === 'native' && PRIVATE_PROCESSES.test(String(event.tags?.['event.process'] ?? '')));

/** Drops every address a context carries: Electron's contexts name the page a renderer was on (url, crashed_url). */
function dropContextUrls(event: ErrorEvent): void {
  for (const context of Object.values(event.contexts ?? {}))
    if (context && typeof context === 'object')
      for (const key of Object.keys(context)) if (/url$/i.test(key)) delete (context as Record<string, unknown>)[key];
}

/** The breadcrumbs that may leave, their text cleaned and their data dropped. */
function keptCrumbs(event: ErrorEvent): ErrorEvent['breadcrumbs'] {
  return event.breadcrumbs
    ?.filter((crumb) => !DROPPED_CRUMBS.has(crumb.category ?? ''))
    .map((crumb) => ({ ...crumb, message: clean(crumb.message), data: undefined }));
}

/**
 * The event with nothing personal left in it: no request, no URLs, keys and emails replaced in the message, the
 * exception texts and the breadcrumbs; or null when it may not leave at all. Only those fields: Sentry's own ids are 32 characters too and must survive.
 */
export function scrub<T extends ErrorEvent>(event: T): T | null {
  if (!mayLeave(event)) return null;
  delete event.request;
  delete event.user;
  dropContextUrls(event);
  if (event.message) event.message = clean(event.message);
  for (const e of event.exception?.values ?? []) e.value = clean(e.value);
  if (event.breadcrumbs) event.breadcrumbs = keptCrumbs(event);
  return event;
}
