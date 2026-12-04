/**
 * One outbound https request to an address the guard has already approved.
 *
 * assertSafeTarget resolves a name and checks every answer, but a plain fetch
 * then resolves the name again, and a hostile DNS server can answer the second
 * time with a private address (DNS rebinding). Here the socket is dialled to the
 * exact address that was checked, while TLS still verifies the original name.
 * Nothing about where the call went is put into an error: callers hand failures
 * to a model, and a model repeats what it is told.
 */
import https from 'node:https';
import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { assertSafeTarget } from './net-guard.ts';
import { Status } from './http-status.ts';
import { IPV4 } from './constants.ts';

/** Why a request did not produce an answer, and nothing more. */
export type PinnedReason = 'blocked' | 'timeout' | 'redirect' | 'network';

/** A request that ended without a usable answer. Its message is only the reason, never the address. */
export class PinnedFailure extends Error {
  /** The reason the request failed. */
  readonly reason: PinnedReason;
  /** `reason` is the only detail kept. */
  constructor(reason: PinnedReason) {
    super(reason);
    this.reason = reason;
  }
}

/** What one request sends. */
export interface PinnedInit {
  /** GET or POST. */
  method: 'GET' | 'POST';
  /** Request headers, already chosen by the caller. */
  headers: Record<string, string>;
  /** The request body, for a POST. */
  body?: string;
  /** Ends the request: a deadline or a cancelled turn. */
  signal: AbortSignal;
  /** The most response bytes read; the rest is dropped and the answer marked truncated. */
  maxBytes: number;
}

/** The answer to one request. */
export interface PinnedResult {
  /** The HTTP status. */
  status: number;
  /** The response's content type, or an empty string. */
  type: string;
  /** The response body as text, at most `maxBytes` of it. */
  body: string;
  /** Whether the body was longer than `maxBytes`. */
  truncated: boolean;
}

/** The request function, replaceable in tests so they never touch the network. */
export type RequestFn = typeof https.request;

/** Check `raw`, then send one request to the checked address. A refused target never reaches the network. */
export async function pinnedRequest(raw: string, init: PinnedInit, request: RequestFn = https.request) {
  const target = await assertSafeTarget(raw, { protocols: ['https:'] }).catch(() => {
    throw new PinnedFailure('blocked');
  });
  return dial(new URL(target.href), target.hostname, preferred(target.addresses), init, request);
}

/** IPv4 first when the name has one: a host without an IPv6 route would otherwise fail where fetch would retry. */
function preferred(addresses: string[]) {
  return addresses.find((a) => isIP(a) === IPV4) ?? addresses[0];
}

/** What Node passes a custom lookup. */
interface LookupOptions {
  /** Whether Node wants every address rather than one. */
  all?: boolean;
}

/** A body read up to its limit. */
interface ReadBody {
  /** The kept text. */
  body: string;
  /** Whether some of it was dropped. */
  truncated: boolean;
}

/** A DNS lookup that answers every question with the one address that was checked. */
function pinnedLookup(address: string) {
  const family = isIP(address);
  /** Node asks for one address or, with `all`, a list; either way it gets the checked one. */
  const lookup = (_host: string, options: LookupOptions, done: (...args: unknown[]) => void) =>
    options?.all ? done(null, [{ address, family }]) : done(null, address, family);
  return lookup;
}

/** Dial `address` for `url`, keeping the name for TLS, with no socket reused from another request. */
function dial(url: URL, host: string, address: string, init: PinnedInit, request: RequestFn) {
  return new Promise<PinnedResult>((resolve, reject) => {
    const options = { method: init.method, headers: init.headers, agent: false, signal: init.signal };
    const pinned = { ...options, lookup: pinnedLookup(address), ...(!isIP(host) && { servername: host }) };
    const req = request(url, pinned as https.RequestOptions, (res) => answer(res, init.maxBytes).then(resolve, reject));
    req.on('error', () => reject(new PinnedFailure(init.signal.aborted ? 'timeout' : 'network')));
    req.end(init.body);
  });
}

/** Read the answer, refusing any redirect: following one would leave the checked address. */
function answer(res: IncomingMessage, maxBytes: number): Promise<PinnedResult> {
  const status = res.statusCode ?? 0;
  if (status >= Status.MULTIPLE_CHOICES && status < Status.BAD_REQUEST) {
    res.destroy();
    return Promise.reject(new PinnedFailure('redirect'));
  }
  return read(res, maxBytes).then(({ body, truncated }) => ({ status, type: contentType(res), body, truncated }));
}

/** The response's content type as one string. */
const contentType = (res: IncomingMessage) => String(res.headers['content-type'] ?? '');

/** The body up to `maxBytes`, stopping the download once it is reached. */
function read(res: IncomingMessage, maxBytes: number) {
  return new Promise<ReadBody>((resolve, reject) => {
    const body = new Collector(maxBytes);
    res.on('data', (chunk: Buffer) => body.add(chunk) || (res.destroy(), resolve(body.done(true))));
    res.on('end', () => resolve(body.done(false)));
    res.on('error', () => reject(new PinnedFailure('network')));
  });
}

/** Keeps at most `maxBytes` of a body. */
class Collector {
  /** The kept bytes. */
  private readonly chunks: Buffer[] = [];
  /** Every byte seen, kept or not. */
  private size = 0;
  /** The most bytes kept. */
  private readonly maxBytes: number;
  /** `maxBytes` is the most kept. */
  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }
  /** Keep what fits of `chunk`; answers whether the whole body still fits. */
  add(chunk: Buffer) {
    this.chunks.push(chunk.subarray(0, Math.max(0, this.maxBytes - this.size)));
    this.size += chunk.length;
    return this.size <= this.maxBytes;
  }
  /** The kept body as text, and whether some was dropped. */
  done(truncated: boolean): ReadBody {
    return { body: Buffer.concat(this.chunks).toString('utf8'), truncated };
  }
}
