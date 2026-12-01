/** Public consent and one-time confirmation pages for a contact's own Composio account. */
import { Router } from 'express';
import { begin, confirmationDetails, consentDetails } from './store.ts';
import { privateApps } from './apps.ts';
import { Status } from '../../../platform/http-status.ts';
/** Public endpoints accept only the short-lived capabilities issued to a WhatsApp contact. */
export const calendarConsent = Router({ caseSensitive: true });
/** Escape only text nodes; form actions point to the same trusted path. */
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://connect.composio.dev; frame-ancestors 'none'; base-uri 'none'",
};
const START =
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect your account · Oya</title><style>body{font:18px/1.5 system-ui;margin:12vh auto;padding:0 1.5rem;max-width:32rem;color:#20231e}button{font:inherit;min-height:44px;padding:.4rem 1rem;cursor:pointer}code{overflow-wrap:anywhere}</style><main>';
/** Consent pages carry no third-party resources or reusable credentials. */
function page(res, body) {
  return res
    .set(HEADERS)
    .type('html')
    .send(START + body + '</main></html>');
}
/** Expired, used and invalid links have one recovery path in the original chat. */
const expired = (res) =>
  page(
    res.status(Status.BAD_REQUEST),
    '<h1>Connection link unavailable</h1><p>Ask your assistant for a new connection link in your original WhatsApp chat.</p>',
  );
/** Explain the specific private read before opening the provider connection. */
function consentPage({ name, app }) {
  const entry = privateApps[app];
  if (!entry) return calendarPage(name);
  const title = 'Connect ' + escape(entry.name) + ' to ' + escape(name);
  const permission = escape(entry.action) + '. The result will be visible in this WhatsApp chat and on linked devices.';
  return `<h1>${title}</h1><p>${permission} Disconnect with /${escape(app)} disconnect.</p><form method="post"><button>Connect with Composio</button></form>`;
}
/** Retain the permission copy for existing Calendar invitations. */
const calendarPage = (name) =>
  '<h1>Connect your calendar to ' +
  escape(name) +
  '</h1><p>Allow this assistant to read the title and time of your next Google Calendar event. Anyone with access to this assistant’s WhatsApp account or linked devices can see the title and time in this chat. You can disconnect it in WhatsApp.</p><form method="post"><button>Connect calendar with Composio</button></form>';
const confirmedPage = ({ code, app }) =>
  '<h1>Confirm in WhatsApp</h1><p>Send this command in the chat where you requested the link. Only do this for your own account.</p><code>/' +
  (app === 'googlecalendar' ? 'calendar' : escape(app)) +
  ' confirm ' +
  escape(code) +
  '</code>';
/** Keep invalid or expired consent tokens on a recoverable page. */
const show = (get, render) => async (req, res) => {
  try {
    return page(res, render(await get(req.params.token)));
  } catch {
    return expired(res);
  }
};
calendarConsent.get('/assistants/calendar/connect/:token', show(consentDetails, consentPage));
calendarConsent.post('/assistants/calendar/connect/:token', async (req, res) => {
  try {
    const url = await begin(req.params.token);
    if (!url) return expired(res);
    res.set(HEADERS).redirect(Status.SEE_OTHER, url);
  } catch {
    return expired(res);
  }
});
calendarConsent.get('/assistants/calendar/return/:token', show(confirmationDetails, confirmedPage));
