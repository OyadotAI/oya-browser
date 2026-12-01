/**
 * Unit tests for what an error report may carry (src/main/app/sentry-scrub.ts): no request, no user, no addresses,
 * no keys or emails, no console or navigation breadcrumbs, and Sentry's own ids left alone.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { clean, scrub } from '../../../../src/main/app/sentry-scrub.ts';
import { REPORT_TEXT_MAX_CHARS } from '../../../../src/main/app/constants.ts';

/** A 32-character key, the length of an Oya API key. */
const KEY = 'k'.repeat(32);

it('replaces addresses, keys and emails in free text, and cuts it short', () => {
  const text = `open https://bank.test/acct?id=9 failed for a@b.co with ${KEY}`;
  assert.equal(clean(text), 'open [redacted] failed for [redacted] with [redacted]');
  assert.equal(clean('word '.repeat(100))?.length, REPORT_TEXT_MAX_CHARS);
});

it('drops the request, the user, and any page address a context names', () => {
  const event: any = scrub({
    type: undefined,
    request: { url: 'https://a.test/' },
    user: { email: 'a@b.co' },
    contexts: {
      electron: { url: 'https://a.test/page', crashed_url: 'https://bank.test/acct' },
      os: { name: 'Windows' },
    },
  });
  assert.deepEqual([event.request, event.user, event.contexts.electron.url], [undefined, undefined, undefined]);
  assert.equal(event.contexts.electron.crashed_url, undefined);
  assert.equal(event.contexts.os.name, 'Windows');
});

it('keeps the real error text, cleaned, so the cause still reads', () => {
  const event: any = scrub({
    type: undefined,
    exception: { values: [{ value: 'database is locked: C:\\t\\db.sqlite' }] },
  });
  assert.equal(event.exception.values[0].value, 'database is locked: C:\\t\\db.sqlite');
});

it('sends no console or navigation breadcrumbs, and no breadcrumb data', () => {
  const event: any = scrub({
    type: undefined,
    breadcrumbs: [
      { category: 'console', message: 'secret' },
      { category: 'navigation', data: { to: 'https://a.test/' } },
      { category: 'app', message: 'started', data: { url: 'https://a.test/' } },
    ],
  });
  assert.deepEqual(event.breadcrumbs, [{ category: 'app', message: 'started', data: undefined }]);
});

it("leaves Sentry's own ids, which are as long as a key, untouched", () => {
  const event: any = scrub({ type: undefined, event_id: KEY, contexts: { trace: { trace_id: KEY } } });
  assert.deepEqual([event.event_id, event.contexts.trace.trace_id], [KEY, KEY]);
});

it('keeps a path readable but not whose it is: the home folder becomes ~', () => {
  assert.equal(
    clean(
      "EBUSY: resource busy or locked, copyfile 'C:\\Users\\Jane\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\History'",
    ),
    "EBUSY: resource busy or locked, copyfile '~\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\History'",
  );
  assert.equal(clean('open /Users/jane/Library/x and /home/jane/.mozilla'), 'open ~/Library/x and ~/.mozilla');
});

it("sends no native crash of a page, the network or the GPU: their memory is the person's browsing", () => {
  for (const process of ['renderer', 'utility', 'Network Service', 'gpu'])
    assert.equal(
      scrub({ type: undefined, platform: 'native', tags: { 'event.process': process } } as any),
      null,
      process,
    );
  for (const process of ['browser', 'shell'])
    assert.notEqual(
      scrub({ type: undefined, platform: 'native', tags: { 'event.process': process } } as any),
      null,
      process,
    );
  assert.notEqual(scrub({ type: undefined, tags: { 'event.process': 'renderer' } } as any), null);
});
