/**
 * The one API an assistant's http tools call: its https address, the key sent with every call, and
 * the header that tells the API which contact is talking. It is its own record, sealed, and never
 * read back with its key: the assistant view spreads every field of the assistant's own data, so a
 * key kept there would one day reach a reader.
 */
import { control } from '../../control/service.ts';
import { HttpError } from '../../../platform/errors.ts';
import { Status } from '../../../platform/http-status.ts';
import { assertSafeTarget } from '../../../platform/net-guard.ts';
import { owned, pack, unpack } from '../records.ts';
import { API_LIMIT } from './constants.ts';

/** The record kind, erased with its assistant. */
export const API_KIND = 'assistant_api';

/** An assistant's API connection as the server uses it. */
export interface ApiConnection {
  /** The https address tool paths are appended to, without a trailing slash. */
  baseUrl: string;
  /** The header that carries the contact's identity, or null to send none. */
  contactHeader: string | null;
  /** The bearer key, or null when none is set. */
  secret: string | null;
}

/** Header names Oya sets itself or that change how the request is framed; the contact must not take them over. */
const RESERVED =
  /^(authorization|host|cookie|connection|transfer-encoding|te|upgrade|accept|x-oya-channel|content-.*|proxy-.*)$/i;
/** An HTTP header name (RFC 9110 token). */
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** A key that fits in a header: printable ASCII, no spaces, so it cannot add a line to the request. */
const KEY = /^[\x21-\x7e]+$/;

/** A refused value, in words an administrator can act on. */
function bad(reason: string): never {
  throw new HttpError(Status.BAD_REQUEST, reason);
}

/** A stored record's connection, or null when there is none. */
export const openConnection = (row): ApiConnection | null => (row ? unpack(API_KIND, row) : null);

/** The connection for assistant `id`, for the server's own use only. */
export const connectionOf = async (store, id: string) => openConnection(await store.get(API_KIND, id));

/** What an administrator sees: whether a key is set, never the key. */
const view = (c: ApiConnection | null) =>
  c && { baseUrl: c.baseUrl, contactHeader: c.contactHeader, hasSecret: !!c.secret };

/** Read assistant `id`'s connection after checking it belongs to `project`. */
export async function readConnection(project: string, id: string) {
  const store = control().store;
  await owned(store, 'assistant', project, id);
  return view(await connectionOf(store, id));
}

/** Check every field before taking a lock, then store the connection. */
export async function saveConnection(project: string, id: string, body) {
  const next = { baseUrl: await checkedBase(body?.baseUrl), contactHeader: header(body?.contactHeader) };
  const secret = key(body?.secret);
  return control().store.transact(async (tx) => {
    await tx.lock('assistant', id);
    await owned(tx, 'assistant', project, id);
    const old = await connectionOf(tx, id);
    return view(store(tx, project, id, { ...next, secret: keptSecret(old, next.baseUrl, secret) }));
  });
}

/** A new key replaces the old; with none given the old one stays only for the same address, so an edit cannot redirect it. */
function keptSecret(old: ApiConnection | null, baseUrl: string, secret: string | null | undefined) {
  if (secret !== undefined) return secret;
  return old?.baseUrl === baseUrl ? old.secret : null;
}

/** Write the sealed record and answer the connection it holds. */
function store(tx, project: string, id: string, connection: ApiConnection) {
  const row = { id, project, assistant: id };
  tx.put(API_KIND, id, { ...row, value: pack(API_KIND, row, connection) });
  return connection;
}

/** Remove assistant `id`'s connection; its http tools then answer that they are not set up. */
export function deleteConnection(project: string, id: string) {
  return control().store.transact(async (tx) => {
    await tx.lock('assistant', id);
    await owned(tx, 'assistant', project, id);
    await tx.delete(API_KIND, id);
  });
}

/** An https address on the public internet, with no credentials, query or fragment. */
async function checkedBase(raw): Promise<string> {
  if (typeof raw !== 'string' || raw.length > API_LIMIT.baseUrl || !URL.canParse(raw))
    bad('Base URL is not a valid address.');
  const url = new URL(raw);
  if (url.protocol !== 'https:') bad('Base URL must start with https://.');
  if (url.username || url.password || url.search || url.hash) bad('Base URL is not a valid address.');
  await assertSafeTarget(url.href, { protocols: ['https:'] }).catch(unsafe);
  return url.href.replace(/\/+$/, '');
}

/** The guard's refusal in the administrator's words; its own message names the address it resolved to. */
function unsafe(e: Error): never {
  if (/could not be resolved/.test(e.message)) bad('Base URL could not be found. Check the address.');
  bad('Base URL points to a private or internal address.');
}

/** The contact header's name, or null for none. */
function header(raw): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > API_LIMIT.header || !TOKEN.test(raw) || RESERVED.test(raw))
    bad('Contact header must be a plain header name other than Authorization, Host, Cookie, Accept or Content-*.');
  return raw;
}

/** A new key, null to clear it, or undefined to leave it as it is. */
function key(raw): string | null | undefined {
  if (raw === undefined || raw === null) return raw;
  if (typeof raw !== 'string' || raw.length > API_LIMIT.secret || !KEY.test(raw))
    bad('API key must be plain text without spaces.');
  return raw;
}
