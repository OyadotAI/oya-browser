/** Search only names and links in the WhatsApp contact’s own Google Drive. */
import { DRIVE_MATCHES, CALENDAR_TITLE_CHARS } from '../constants.ts';
/** Treat a filename as a Drive query literal, including apostrophes and backslashes. */
function args(name) {
  const literal = name.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
  return {
    q: "trashed = false and name contains '" + literal + "'",
    spaces: 'drive',
    pageSize: DRIVE_MATCHES,
    fields: 'files(name,webViewLink)',
  };
}
/** A filename can be returned even when Drive does not provide an openable link. */
function fileLabel(file) {
  const name = typeof file?.name === 'string' && file.name.slice(0, CALENDAR_TITLE_CHARS);
  if (!name) return '';
  const url = typeof file.webViewLink === 'string' && URL.parse(file.webViewLink);
  return url?.protocol === 'https:' && !url.username && !url.password ? name + ' · ' + url.href : name;
}
/** Both command and natural request require a bounded single-line filename. */
export const driveQuery =
  /^(?:\/googledrive\s+|(?:please )?find (?:the file )?)([^\r\n]{1,100}?)(?: in my Google Drive[.!?]?)?$/i;
/** One metadata-only read, verified against the pinned Composio action contract. */
export const driveAction = {
  name: 'Google Drive',
  action: 'Find a file by name',
  hint: '/googledrive Welcome pack',
  pattern: driveQuery,
  tool: 'GOOGLEDRIVE_LIST_FILES',
  version: '20261125_00',
  args,
  result: (r) =>
    (Array.isArray(r.files) && r.files.slice(0, DRIVE_MATCHES).map(fileLabel).filter(Boolean).join('\n')) ||
    'No matching files in your Google Drive.',
};
