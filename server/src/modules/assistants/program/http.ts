/**
 * Runs an http tool: one call to the assistant's own API. The model chooses only the values of the
 * tool's declared inputs. The address, method, key, the contact header and the channel header all
 * come from the saved tool, the connection and the turn, so nothing the model is told can point the
 * call elsewhere or change who it is for. The contact is only as trustworthy as its channel, which
 * is why the channel is always sent: a WhatsApp number is verified by WhatsApp; an sdk or webhook
 * contact is whatever the project's own server named; a tester turn never carries one, and a
 * preview carries one only when an administrator names it. Every failure the model reads is one of
 * a few fixed sentences: it never learns the address, the key or what the API said in its error.
 */
import {
  pinnedRequest,
  PinnedFailure,
  type PinnedReason,
  type PinnedResult,
} from '../../../platform/pinned-request.ts';
import { Status } from '../../../platform/http-status.ts';
import { PROGRAM_LIMIT as limit, HTTP_TOOL_MS, HTTP_BODY_FACTOR } from './constants.ts';
import { previewing } from './lifecycle.ts';
import type { ApiConnection } from './connection.ts';
import { inputName } from './inputs.ts';

/** What a call needs beyond the model's arguments, taken from the turn, never from the model. */
export interface CallContext {
  /** The assistant's API connection, or null when none is set. */
  connection: ApiConnection | null;
  /** The contact this turn is for, or null when it is not known. */
  contact: string | null;
  /** Where the turn came from (whatsapp, sdk, webhook, test or preview), so the API can judge the contact. */
  channel: string;
  /** Set once a request reached the API, so a builder's test is told only when it really called out. */
  sent?: boolean;
  /** The id of the message this turn answers, for inputs Oya fills from it. */
  messageId?: string;
}

/** What the model reads when the call did not produce an answer. */
const FAILED: Record<PinnedReason, string> = {
  blocked: "The service's address is not allowed.",
  timeout: 'The service did not answer in time. Nothing was confirmed.',
  redirect: 'The service tried to redirect, which is not allowed.',
  network: 'The service could not be reached. Nothing was confirmed.',
};
/** What the model reads when no key is set. */
const NOT_SET_UP = 'This tool is not set up yet.';
/** What the model reads beside a cut-off answer. */
const CUT = "The service's answer was too long and was cut off.";
/** A path placeholder naming one input. */
const PLACEHOLDER = /\{([a-z][a-z0-9_]*)\}/g;
/** The header that tells the API which channel the contact came through. */
const CHANNEL_HEADER = 'x-oya-channel';
/** A contact value that can go in a header as it is. */
const HEADER_SAFE = /^[\x20-\x7e]+$/;

/** Call the API for `tool` and record the step in `trace`, with inputs and output only in a builder's test. */
export async function callHttp(tool, input, call: CallContext | undefined, trace, signal?: AbortSignal) {
  try {
    const output = await answer(tool, input, call, signal);
    trace.push({ name: tool.name, status: 'completed', ...(previewing(trace) && { input, output }) });
    return output;
  } catch (e) {
    trace.push({ name: tool.name, status: 'failed', error: e.message, ...(previewing(trace) && { input }) });
    throw e;
  }
}

/** The API's answer as the model will read it; a status outside 2xx is a failure. */
async function answer(tool, input, call: CallContext | undefined, signal?: AbortSignal) {
  const api = call?.connection;
  if (!api?.secret) throw Error(NOT_SET_UP);
  const result = await send(tool, input, api, call, signal);
  if (result.status < Status.OK || result.status >= Status.MULTIPLE_CHOICES)
    throw Error(`The service answered with an error (${result.status}). Nothing was confirmed.`);
  return output(result);
}

/** Send the request, bounded by its own timeout and by the turn's. */
function send(tool, input, api: ApiConnection, call: CallContext, signal?: AbortSignal) {
  const { url, body } = target(tool, input, api.baseUrl);
  const init = { method: tool.method, headers: headers(api, call, body !== undefined), body };
  const maxBytes = limit.output * HTTP_BODY_FACTOR;
  return pinnedRequest(url.href, { ...init, signal: ended(signal), maxBytes }).then(
    (result) => ((call.sent = true), result),
    (e) => reached(call, e),
  );
}

/** A failed call still reached the API unless the address was refused before sending; then its fixed sentence. */
function reached(call: CallContext, e: unknown): never {
  call.sent = !(e instanceof PinnedFailure && e.reason === 'blocked');
  return failed(e);
}

/** The call's own timeout, ended sooner by the turn's when there is one. */
function ended(signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(HTTP_TOOL_MS);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** Any failure as its fixed sentence; an unexpected error is treated as an unreachable service. */
function failed(e: unknown): never {
  throw Error(FAILED[e instanceof PinnedFailure ? e.reason : 'network']);
}

/** The full address and body: placeholders filled, the remaining inputs as a query (GET) or a JSON body (POST). */
function target(tool, input, baseUrl: string) {
  const used = new Set<string>();
  const path = tool.path.replace(PLACEHOLDER, (_m: string, k: string) => (used.add(k), segment(tool, k, input[k])));
  const url = new URL(baseUrl + path);
  const rest = remaining(tool, input, used);
  if (tool.method === 'GET') for (const [k, v] of Object.entries(rest)) url.searchParams.set(k, asText(v));
  if (!within(url, baseUrl)) throw Error(unusable(tool));
  return { url, body: tool.method === 'POST' ? JSON.stringify(rest) : undefined };
}

/** The inputs the path did not use and the call has values for, under their own names. */
function remaining(tool, input, used: Set<string>) {
  const names = tool.inputs.map(inputName).filter((k) => !used.has(k) && Object.hasOwn(input, k));
  return Object.fromEntries(names.map((k) => [k, input[k]]));
}

/** One path segment from an input value; empty, `.` and `..` would change which path is called. */
function segment(tool, name: string, value) {
  const text = value === null || value === undefined ? '' : asText(value);
  if (!text || text === '.' || text === '..') throw Error(unusable(tool, name));
  return encodeURIComponent(text);
}

/** A value as address text: strings and numbers as they are, anything structured as its JSON. */
const asText = (value): string => (value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value));

/** What the model reads when a value cannot be placed in the address. */
const unusable = (tool, name = 'an input') => `${tool.name} cannot use the value given for ${name}.`;

/** Whether the built address is still on the API's own origin and under its base path. */
function within(url: URL, baseUrl: string) {
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/$/, '');
  return url.origin === base.origin && (url.pathname === base.pathname || url.pathname.startsWith(prefix + '/'));
}

/** The key, what the call accepts, the channel, and the contact when the API asked for it and it is header-safe. */
function headers(api: ApiConnection, call: CallContext, json: boolean): Record<string, string> {
  return {
    authorization: 'Bearer ' + api.secret,
    accept: 'application/json, text/plain;q=0.9',
    [CHANNEL_HEADER]: call.channel,
    ...(json && { 'content-type': 'application/json' }),
    ...contactHeader(api, call.contact),
  };
}

/** The contact under the API's chosen header name, when it asked for one and the value is header-safe. */
const contactHeader = (api: ApiConnection, contact: string | null) =>
  api.contactHeader && contact && HEADER_SAFE.test(contact) ? { [api.contactHeader]: contact } : {};

/** JSON when the API says it is JSON and it is whole; otherwise text. A cut-off answer says so. */
function output({ body, type, truncated }: PinnedResult) {
  const text = body.slice(0, limit.output);
  if (truncated || body.length > limit.output) return { partial: text, note: CUT };
  if (!/json/i.test(type)) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
