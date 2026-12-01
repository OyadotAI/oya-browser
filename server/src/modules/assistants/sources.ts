/** Builder-attached venue addresses: the only pages a model may choose to open without the contact sending a link. */

/** A bare host such as `bath-yoga.co.uk` or `bath-yoga.co.uk/classes`, as spreadsheets often store websites. */
const BARE_HOST = /^([a-z0-9-]+\.)+[a-z]{2,}(\/\S*)?$/i;
/** An address that already names its scheme. */
const WEB_SCHEME = /^https?:\/\//i;

/**
 * Every web address in the program's function data, normalised. The builder wrote this data, so choosing among it
 * cannot leak private chat: an exact match against a fixed set leaves no room to encode memory in a path or query.
 */
export function builderUrls(program): Set<string> {
  const found = new Set<string>();
  for (const tool of program?.tools ?? []) collect(tool?.data, found);
  return found;
}
/** Walk attached JSON for strings; data is bounded by the program's attachment limit. */
function collect(value, found: Set<string>) {
  if (typeof value === 'string') return void addUrl(value, found);
  if (value && typeof value === 'object') for (const item of Object.values(value)) collect(item, found);
}
/** Record a plain page address; a query or fragment can carry a capability (signed link, webhook), so those stay out. */
function addUrl(text: string, found: Set<string>) {
  const href = normalise(text);
  if (href && !/[?#]/.test(href)) found.add(href);
}
/** One canonical spelling for both sides of the comparison, or undefined when the text is not a web address. */
export function normalise(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  const candidate = withScheme(text.trim());
  if (!candidate) return undefined;
  try {
    return new URL(candidate).href;
  } catch {
    return undefined;
  }
}
/** The text as an absolute address, giving a bare host https; empty when it is neither. */
function withScheme(text: string): string {
  if (WEB_SCHEME.test(text)) return text;
  return BARE_HOST.test(text) ? 'https://' + text : '';
}
/** The model's requested address only when the builder listed exactly that page; anything else is ignored. */
export function allowedUrl(allowed: Set<string>, requested: unknown): string | undefined {
  const href = normalise(requested);
  return href && allowed.has(href) ? href : undefined;
}
