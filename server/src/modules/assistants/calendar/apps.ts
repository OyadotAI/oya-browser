/** Fixed, read-only Composio actions for the authenticated WhatsApp contact's own accounts. */
import { driveAction, driveQuery } from './drive.ts';
import { CALENDAR_TITLE_CHARS } from '../constants.ts';
/** Restrict provider arguments to a single resource identifier supplied by the contact. */
const issue = /\b([A-Z][A-Z0-9_]{0,19}-\d{1,12})\b/i;
const task = /(?:\/clickup|clickup\s+task)\s+#?([a-z0-9_-]{2,64})\b/i;
const sheet = /(?:\/googlesheets|spreadsheet)\s+([a-zA-Z0-9_-]{10,100})\b/i;
const noInput = () => ({});
/** Keep arbitrary provider fields out of replies and cap each displayed value. */
const label = (...parts) =>
  parts
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => v.slice(0, CALENDAR_TITLE_CHARS))
    .join(' · ');
/** Each row describes exactly one read and the output disclosed after the contact consents. */
export const privateApps = {
  googledrive: driveAction,
  jira: {
    name: 'Jira',
    action: 'Read an issue by key',
    hint: '/jira OPS-42',
    pattern: issue,
    tool: 'JIRA_GET_ISSUE',
    version: '20261120_00',
    args: (id) => ({ issue_id_or_key: id.toUpperCase(), fields: ['summary', 'status'] }),
    result: (r) => label(r.key, r.fields?.summary, r.fields?.status?.name, safeLink(r.browser_url)),
  },
  clickup: {
    name: 'ClickUp',
    action: 'Read a task by ID',
    hint: '/clickup TASK_ID',
    pattern: task,
    tool: 'CLICKUP_GET_TASK',
    version: '20261116_00',
    args: (id) => ({ task_id: id }),
    result: (r) => label(r.name, r.status?.status, safeLink(r.url)),
  },
  linkedin: {
    name: 'LinkedIn',
    action: 'Read my profile',
    hint: '/linkedin',
    tool: 'LINKEDIN_GET_MY_INFO',
    version: '20261124_00',
    args: noInput,
    result: (r) =>
      label(
        [r.localizedFirstName, r.localizedLastName].filter((v) => typeof v === 'string').join(' '),
        r.localizedHeadline,
      ),
  },
  facebook: {
    name: 'Facebook',
    action: 'Read my profile',
    hint: '/facebook',
    tool: 'FACEBOOK_GET_CURRENT_USER',
    version: '20261116_01',
    args: () => ({ fields: 'name' }),
    result: (r) => label(r.name),
  },
  gmail: {
    name: 'Gmail',
    action: 'Read my mailbox address',
    hint: '/gmail',
    tool: 'GMAIL_GET_PROFILE',
    version: '20261125_00',
    args: () => ({ user_id: 'me' }),
    result: (r) => label(r.emailAddress),
  },
  slack: {
    name: 'Slack',
    action: 'Read my workspace and username',
    hint: '/slack',
    tool: 'SLACK_TEST_AUTH',
    version: '20261116_01',
    args: noInput,
    result: (r) => label(r.team, r.user),
  },
  googlesheets: {
    name: 'Google Sheets',
    action: 'Read a spreadsheet title by ID',
    hint: '/googlesheets SPREADSHEET_ID',
    pattern: sheet,
    tool: 'GOOGLESHEETS_GET_SPREADSHEET_INFO',
    version: '20261125_00',
    args: (id) => ({ spreadsheet_id: id, fields: 'properties.title,spreadsheetUrl' }),
    result: (r) => label(r.properties?.title, safeLink(r.spreadsheetUrl)),
  },
};
/** Only return a public HTTPS link supplied in the documented result field. */
function safeLink(value) {
  const url = typeof value === 'string' && URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : '';
}
/** Require an explicit app command or a narrow natural-language request for that app. */
export function appIntent(text) {
  const trimmed = text.trim();
  const token = trimmed.match(/^\/(\w+)\b/);
  const app = token?.[1].toLowerCase() ?? naturalApp(trimmed);
  if (!app || !Object.hasOwn(privateApps, app)) return null;
  const resource = privateApps[app].pattern?.exec(trimmed)?.[1] || '';
  const kind = token ? commandKind(app, trimmed.slice(token[0].length).trim(), resource) : naturalKind(trimmed);
  return { app, kind, resource };
}
/** Only an exact command can consume a proof or send a private read. */
function commandKind(app, args, resource) {
  if (/^confirm [a-z0-9_-]+$/i.test(args)) return 'confirm';
  if (/^disconnect$/i.test(args)) return 'disconnect';
  if (/^(?:confirm|disconnect)\b/i.test(args)) return 'usage';
  if (!args || (resource && args === resource)) return 'read';
  return 'usage';
}
/** Limit natural private reads to small affirmative phrases with no trailing instructions. */
function naturalKind(text) {
  const pattern =
    /^(?:please )?(?:show|read|check|open|look up) (?:my (?:linkedin|facebook) profile|(?:jira (?:issue )?|clickup task )[a-z0-9_-]+)[?.!]?$/i;
  if (/ in my Google Drive[.!?]?$/i.test(text) && /^((please )?find) /i.test(text) && driveQuery.test(text))
    return 'read';
  return pattern.test(text) ? 'read' : 'usage';
}
/** Recognized private reads from other channels reveal only how to authorize. */
export const privateChannelHelp =
  'Send this request in your WhatsApp chat with the assistant to use your own connected account.';
/** Ordinary chat about a vendor must not cause an account lookup. */
function naturalApp(text) {
  if (/\bmy google drive\b/i.test(text)) return 'googledrive';
  if (/\bjira\b/i.test(text) && issue.test(text)) return 'jira';
  if (task.test(text)) return 'clickup';
  return text.match(/\bmy (linkedin|facebook) profile\b/i)?.[1].toLowerCase();
}
