/**
 * A stand-in for outbound https: DNS answered by the test, and https.request replaced by one that
 * records each request and answers from the test, so nothing reaches the network. Restore with
 * mock.restoreAll() in afterEach.
 */
import https from 'node:https';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mock } from 'node:test';
import { syncBuiltinESMExports } from 'node:module';

/** How the fake server answers: a response, never ('hang', until aborted), or a dropped connection. */
export type FakeReply = { status?: number; type?: string; body?: string } | 'hang' | 'error';

/** One request the fake received. */
export interface SentRequest {
  /** The address asked for, before the pinned lookup. */
  url: URL;
  /** The request options, including the pinned lookup and TLS name. */
  options: any;
  /** The body written, if any. */
  body?: string;
}

/** Makes every DNS lookup answer `addresses`. */
export function resolveTo(addresses: string[]) {
  mock.method(dns.promises, 'lookup', async () =>
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
  );
  syncBuiltinESMExports();
}

/** Replaces https.request; `reply` answers each request. Returns the requests it receives. */
export function fakeHttps(reply: FakeReply | ((sent: SentRequest) => FakeReply)) {
  const sent: SentRequest[] = [];
  mock.method(https, 'request', (url: URL, options: any, callback: (res: unknown) => void) => {
    const req: any = new EventEmitter();
    req.end = (body?: string) => {
      const record = { url, options, body };
      sent.push(record);
      answer(req, options, callback, typeof reply === 'function' ? reply(record) : reply);
    };
    return req;
  });
  return sent;
}

/** Answer one request the way `reply` says. */
function answer(req: EventEmitter, options: any, callback: (res: unknown) => void, reply: FakeReply) {
  if (reply === 'hang') return options.signal?.addEventListener('abort', () => req.emit('error', Error('aborted')));
  if (reply === 'error') return queueMicrotask(() => req.emit('error', Error('ECONNRESET')));
  queueMicrotask(() => callback(response(reply)));
}

/** A readable response with a status, a content type and a body. */
function response({ status = 200, type = 'application/json', body = '' }) {
  const res: any = Readable.from([Buffer.from(body)]);
  res.statusCode = status;
  res.headers = { 'content-type': type };
  return res;
}
