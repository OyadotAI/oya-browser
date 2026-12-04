/**
 * Unit tests for the pinned outbound request: it dials only the address the guard checked, keeps
 * the name for TLS, refuses private targets and redirects before following them, caps the body, and
 * names a failure only by its reason.
 */
import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { pinnedRequest, PinnedFailure } from '../../../src/platform/pinned-request.ts';
import { fakeHttps, resolveTo } from '../support/https.ts';

/** A GET with no deadline reached. */
const init = (over = {}) => ({
  method: 'GET' as const,
  headers: {},
  signal: new AbortController().signal,
  maxBytes: 1_000,
  ...over,
});

/** The failure reason a rejected request carries. */
async function reason(promise: Promise<unknown>) {
  const error = await promise.catch((e) => e);
  assert.ok(error instanceof PinnedFailure, String(error));
  return error.reason;
}

describe('pinnedRequest', () => {
  afterEach(() => mock.restoreAll());

  it('dials the address that was checked, whatever DNS answers later, and keeps the name for TLS', async () => {
    resolveTo(['93.184.216.34']);
    const sent = fakeHttps({ body: '{"ok":true}' });
    const result = await pinnedRequest('https://api.example.test/v1', init());
    assert.deepEqual(result, { status: 200, type: 'application/json', body: '{"ok":true}', truncated: false });
    const { options } = sent[0];
    assert.deepEqual([options.servername, options.agent], ['api.example.test', false]);
    options.lookup('api.example.test', {}, (_e, address) => assert.equal(address, '93.184.216.34'));
    options.lookup('api.example.test', { all: true }, (_e, list) =>
      assert.deepEqual(list, [{ address: '93.184.216.34', family: 4 }]),
    );
  });

  it('prefers an IPv4 answer, since a host without an IPv6 route would fail on the first address', async () => {
    resolveTo(['2606:2800:220:1::1', '93.184.216.34']);
    const sent = fakeHttps({ body: '{}' });
    await pinnedRequest('https://api.example.test/', init());
    sent[0].options.lookup('api.example.test', {}, (_e, address) => assert.equal(address, '93.184.216.34'));
  });

  it('sends no TLS name to an address given as an IP literal', async () => {
    const sent = fakeHttps({ body: 'ok', type: 'text/plain' });
    await pinnedRequest('https://93.184.216.34/', init());
    assert.equal(sent[0].options.servername, undefined);
  });

  it('refuses a private or plain-http target without sending anything', async () => {
    const sent = fakeHttps({ body: '{}' });
    resolveTo(['10.0.0.5']);
    assert.equal(await reason(pinnedRequest('https://internal.example.test/', init())), 'blocked');
    resolveTo(['93.184.216.34']);
    assert.equal(await reason(pinnedRequest('http://api.example.test/', init())), 'blocked');
    assert.equal(sent.length, 0);
  });

  it('refuses to follow a redirect', async () => {
    resolveTo(['93.184.216.34']);
    fakeHttps({ status: 302 });
    assert.equal(await reason(pinnedRequest('https://api.example.test/', init())), 'redirect');
  });

  it('keeps at most maxBytes of the body and says it was cut', async () => {
    resolveTo(['93.184.216.34']);
    fakeHttps({ body: 'x'.repeat(50) });
    const result = await pinnedRequest('https://api.example.test/', init({ maxBytes: 10 }));
    assert.deepEqual([result.body, result.truncated], ['x'.repeat(10), true]);
  });

  it('names a stopped request a timeout and a dropped connection a network failure', async () => {
    resolveTo(['93.184.216.34']);
    fakeHttps('hang');
    const stop = new AbortController();
    const pending = reason(pinnedRequest('https://api.example.test/', init({ signal: stop.signal })));
    setImmediate(() => stop.abort());
    assert.equal(await pending, 'timeout');
    mock.restoreAll();
    resolveTo(['93.184.216.34']);
    fakeHttps('error');
    assert.equal(await reason(pinnedRequest('https://api.example.test/', init())), 'network');
  });
});
