/**
 * Unit tests for per-key usage accounting: hourly counters keyed by key
 * fingerprint, browser-seconds for connected browsers, the hour rollover, and
 * the usage table they are written to, read back from and restored out of.
 */
import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as usage from '../../../src/platform/usage.ts';
import { fingerprint, keyHash } from '../../../src/platform/audit.ts';
import { getConnection } from '../../../src/platform/storage/index.ts';
import { MS_PER_HOUR, MS_PER_SECOND } from '../../../src/platform/constants.ts';

/** A browser's connected time in the drain test. */
const CONNECTED_SECONDS = 30;

/** The stored row for a key, or undefined. */
const storedRow = async (key: string) => (await getConnection().select('usage', { api_key: fingerprint(key) }))[0];

/** 10:15 UTC on a fixed day, so the hour bucket is predictable. */
const T0 = Date.UTC(2026, 0, 1, 10, 15);
/** From T0 to the next hour is 45 minutes; this is the rest of it. */
const FIFTEEN_MINUTES = 15 * 60_000;

describe('usage', () => {
  beforeEach(async () => {
    mock.timers.enable({ apis: ['Date'], now: T0 });
    usage.reset();
    await getConnection().delete('usage', {});
  });
  afterEach(() => mock.timers.reset());

  it('adds to a counter for the key’s current hour', () => {
    usage.record('key-a', 'commands');
    usage.record('key-a', 'commands', 2);
    const now = usage.current('key-a');
    assert.equal(now.commands, 3);
    assert.equal(now.hour, '2026-01-01T10:00:00.000Z');
  });

  it("forgets an erased owner's counters, open clocks and ended hours included, so no flush writes them back", async () => {
    usage.record('key-a', 'commands');
    usage.browserConnected('key-a', 'cloud-a', true);
    usage.record('key-b', 'commands');
    mock.timers.tick(MS_PER_HOUR);
    usage.record('key-a', 'commands');
    usage.forget(new Set([fingerprint('key-a')]));
    const actors = usage.snapshot().map((r) => r.actor);
    assert.equal(actors.length, 1);
    assert.equal(usage.current('key-a').commands, 0);
    assert.equal(usage.current('key-a').openBrowsers, 0);
    await usage.drain();
    assert.equal(await storedRow('key-a'), undefined);
  });

  it('ignores unknown fields, non-numbers and a missing key', () => {
    usage.record('key-a', 'not_a_field');
    usage.record('key-a', 'commands', NaN);
    usage.record('', 'commands');
    assert.equal(usage.current('key-a').commands, 0);
    assert.equal(usage.snapshot().length, 0);
  });

  it('reads an earlier hour’s counters as zero, so an hourly block lifts', () => {
    usage.record('key-a', 'sandboxes_created', 5);
    mock.timers.tick(MS_PER_HOUR);
    assert.equal(usage.current('key-a').sandboxes_created, 0);
  });

  it('starts a fresh bucket on the first write of a new hour, and still writes the ended hour', async () => {
    usage.record('key-a', 'commands', 4);
    mock.timers.tick(MS_PER_HOUR);
    usage.record('key-a', 'commands');
    assert.equal(usage.current('key-a').commands, 1);
    await usage.drain();
    const rows = await getConnection().select('usage', { api_key: fingerprint('key-a') }, { order: ['hour', 'asc'] });
    assert.deepEqual(
      rows.map((r) => r.commands),
      [4, 1],
    );
  });

  it('counts a connected browser as started and open', () => {
    usage.browserConnected('key-a', 'b1');
    const now = usage.current('key-a');
    assert.equal(now.browsers_started, 1);
    assert.equal(now.openBrowsers, 1);
  });

  it('books the seconds a browser was connected when it disconnects', () => {
    usage.browserConnected('key-a', 'b1');
    mock.timers.tick(90 * MS_PER_SECOND);
    usage.browserDisconnected('key-a', 'b1');
    const now = usage.current('key-a');
    assert.equal(now.browser_seconds, 90);
    assert.equal(now.openBrowsers, 0);
  });

  it('books cloud_seconds only for a browser this server runs', () => {
    usage.browserConnected('key-a', 'cloud-1', true);
    usage.browserConnected('key-a', 'desk-1');
    mock.timers.tick(10 * MS_PER_SECOND);
    usage.browserDisconnected('key-a', 'cloud-1');
    usage.browserDisconnected('key-a', 'desk-1');
    assert.equal(usage.current('key-a').browser_seconds, 20);
    assert.equal(usage.current('key-a').cloud_seconds, 10);
  });

  it('adds a key’s billed counters to its owner’s own row, and nothing else', async () => {
    usage.billTo('key-a', 'user-1');
    usage.record('key-a', 'agent_steps', 3);
    usage.record('key-a', 'commands', 5);
    await usage.drain();
    const [person] = await getConnection().select('usage', { api_key: usage.personRow('user-1') });
    assert.equal(person.agent_steps, 3);
    assert.equal(person.commands, 0);
  });

  it('keeps the owner’s total when the key that spent it is deleted', async () => {
    usage.billTo('key-a', 'user-1');
    usage.record('key-a', 'agent_steps', 3);
    await usage.drain();
    await getConnection().delete('usage', { api_key: fingerprint('key-a') });
    const [person] = await getConnection().select('usage', { api_key: usage.personRow('user-1') });
    assert.equal(person.agent_steps, 3);
  });

  describe('when a key changes owner', () => {
    const TTL = 60_000;
    /** The person row's agent_steps for `userId` after a drain. */
    const stepsOf = async (userId: string) =>
      (await getConnection().select('usage', { api_key: usage.personRow(userId) }))[0]?.agent_steps ?? 0;

    it('books to the new owner once the old one is older than the TTL and read again', async () => {
      usage.setOwnerResolver(async () => 'user-2', TTL);
      usage.billTo('key-a', 'user-1');
      usage.record('key-a', 'commands', 1);
      mock.timers.tick(TTL);
      await usage.refreshOwners();
      usage.record('key-a', 'agent_steps', 4);
      await usage.drain();
      assert.deepEqual([await stepsOf('user-1'), await stepsOf('user-2')], [0, 4]);
    });

    it('keeps the old owner while it cannot be read, and stops booking a key that lost its owner', async () => {
      usage.setOwnerResolver(async () => {
        throw new Error('pool exhausted');
      }, TTL);
      usage.billTo('key-a', 'user-1');
      usage.record('key-a', 'commands', 1);
      mock.timers.tick(TTL);
      await usage.refreshOwners();
      usage.record('key-a', 'agent_steps', 1);
      usage.setOwnerResolver(async () => null, TTL);
      await usage.refreshOwners();
      usage.record('key-a', 'agent_steps', 1);
      await usage.drain();
      assert.equal(await stepsOf('user-1'), 1);
    });

    it('reads the owner again at once when its project is forgotten, and only that project’s', async () => {
      const resolved: string[] = [];
      usage.setOwnerResolver(async (digest) => (resolved.push(digest), 'user-2'), TTL);
      for (const key of ['key-a', 'key-b']) (usage.billTo(key, 'user-1'), usage.record(key, 'commands', 1));
      usage.forgetOwner(`prj_${keyHash('key-a').slice(0, 24)}`);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(resolved, [keyHash('key-a')]);
    });
  });

  it('reads an owner marked out of date during a round right after that round', async () => {
    let release = () => {};
    const read: string[] = [];
    usage.setOwnerResolver(async (digest) => {
      read.push(digest);
      if (read.length === 1) await new Promise<void>((r) => (release = r));
      return 'user-1';
    }, 60_000);
    for (const key of ['key-a', 'key-b']) (usage.billTo(key, 'user-1'), usage.record(key, 'commands', 1));
    usage.forgetOwner(`prj_${keyHash('key-a').slice(0, 24)}`);
    await new Promise((resolve) => setImmediate(resolve));
    const next = usage.refreshOwners();
    usage.forgetOwner(`prj_${keyHash('key-b').slice(0, 24)}`);
    release();
    await next;
    assert.deepEqual(read, [keyHash('key-a'), keyHash('key-b')]);
  });

  it('stops reading owners of keys idle a whole hour, and never runs two rounds at once', async () => {
    let reads = 0;
    usage.setOwnerResolver(async () => (reads++, 'user-1'), 60_000);
    usage.billTo('key-idle', 'user-1');
    mock.timers.tick(MS_PER_HOUR);
    await Promise.all([usage.refreshOwners(), usage.refreshOwners()]);
    usage.record('key-idle', 'agent_steps', 1);
    await usage.drain();
    assert.equal(reads, 0);
    const [person] = await getConnection().select('usage', { api_key: usage.personRow('user-1') });
    assert.equal(person, undefined, 'an owner dropped while idle is learned again at admission');
  });

  it('keeps billing the owner of an agent run that carries on past the hour without a new admission', async () => {
    usage.setOwnerResolver(async () => 'user-1', 60_000);
    usage.billTo('key-a', 'user-1');
    usage.record('key-a', 'agent_steps', 1);
    mock.timers.tick(MS_PER_HOUR - FIFTEEN_MINUTES); // 10:15 to 11:00, an hour boundary but not an idle hour
    await usage.refreshOwners();
    usage.record('key-a', 'agent_steps', 1);
    await usage.drain();
    const rows = await getConnection().select('usage', { api_key: usage.personRow('user-1') });
    assert.equal(
      rows.reduce((sum, r) => sum + r.agent_steps, 0),
      2,
    );
  });

  it('keeps an owner just admitted, before its key records anything', async () => {
    usage.setOwnerResolver(async () => 'user-1', 60_000);
    usage.billTo('key-a', 'user-1');
    mock.timers.tick(MS_PER_HOUR - FIFTEEN_MINUTES);
    await usage.refreshOwners();
    usage.record('key-a', 'agent_steps', 1);
    await usage.drain();
    const [person] = await getConnection().select('usage', { api_key: usage.personRow('user-1') });
    assert.equal(person?.agent_steps, 1);
  });

  it('counts each billed step as use, so a run longer than an hour keeps its owner', async () => {
    usage.setOwnerResolver(async () => 'user-1', 60_000);
    usage.billTo('key-a', 'user-1');
    mock.timers.tick(50 * 60_000);
    usage.record('key-a', 'agent_steps', 1);
    mock.timers.tick(20 * 60_000); // 70 minutes after admission, 20 after the last step
    await usage.refreshOwners();
    usage.record('key-a', 'agent_steps', 1);
    await usage.drain();
    const rows = await getConnection().select('usage', { api_key: usage.personRow('user-1') });
    assert.equal(
      rows.reduce((sum, r) => sum + r.agent_steps, 0),
      2,
    );
  });

  it('keeps billing the owner of a cloud browser left open across the hour', async () => {
    usage.setOwnerResolver(async () => 'user-1', 60_000);
    usage.billTo('key-a', 'user-1');
    usage.browserConnected('key-a', 'cloud-1', true);
    mock.timers.tick(MS_PER_HOUR);
    await usage.refreshOwners();
    await usage.drain();
    const rows = await getConnection().select('usage', { api_key: usage.personRow('user-1') });
    assert.equal(
      rows.reduce((sum, r) => sum + r.cloud_seconds, 0),
      MS_PER_HOUR / MS_PER_SECOND,
    );
  });

  it('bills nothing to anyone for a key with no owner learned', () => {
    usage.billTo('', 'user-1');
    usage.record('key-a', 'agent_steps', 3);
    assert.equal(usage.snapshot().length, 1);
  });

  it('ignores a disconnect for a browser it never saw', () => {
    usage.browserDisconnected('key-a', 'ghost');
    usage.browserDisconnected('', 'ghost');
    assert.equal(usage.current('key-a').browser_seconds, 0);
  });

  it('lists activity by a short fingerprint, never the key itself', () => {
    usage.record('secret-key', 'commands');
    const [row] = usage.snapshot();
    assert.equal(row.actor, fingerprint('secret-key').slice(0, 12));
    assert.ok(!JSON.stringify(row).includes('secret-key'));
  });

  it('answers history from the usage table, newest hour first', async () => {
    usage.record('key-a', 'commands');
    await usage.drain();
    const out = await usage.history('key-a');
    assert.equal(out.source, 'database');
    assert.equal(out.rows[0].commands, 1);
    assert.equal(out.rows[0].hour, '2026-01-01T10:00:00.000Z');
  });

  it('answers history from the live bucket, with the error, when storage cannot be read', async () => {
    usage.record('key-a', 'commands');
    const select = mock.method(getConnection(), 'select', async () => Promise.reject(new Error('storage down')));
    const out = await usage.history('key-a');
    select.mock.restore();
    assert.deepEqual([out.source, out.error, out.rows[0].commands], ['memory', 'storage down', 1]);
  });

  it('continues the current hour’s counters after a restart, so a quota cannot be reset by one', async () => {
    usage.record('key-a', 'commands', 2);
    await usage.drain();
    usage.reset();
    await usage.restore();
    assert.equal(usage.current('key-a').commands, 2);
  });

  it('restores nothing from an earlier hour', async () => {
    usage.record('key-a', 'commands', 2);
    await usage.drain();
    usage.reset();
    mock.timers.tick(MS_PER_HOUR);
    await usage.restore();
    assert.equal(usage.snapshot().length, 0);
  });

  it('settles open browsers and writes their seconds on drain', async () => {
    usage.browserConnected('key-a', 'b1');
    mock.timers.tick(CONNECTED_SECONDS * MS_PER_SECOND);
    await usage.drain();
    const row = await storedRow('key-a');
    assert.deepEqual([row.browser_seconds, row.browsers_started], [CONNECTED_SECONDS, 1]);
  });

  it('keeps counters a failed write could not store, ended hours included, logs it, and writes them on the next flush', async () => {
    const error = mock.method(console, 'error', () => {});
    const upsert = mock.method(getConnection(), 'upsert', async () => Promise.reject(new Error('storage down')));
    usage.record('key-a', 'commands');
    mock.timers.tick(MS_PER_HOUR);
    usage.record('key-a', 'commands', 2);
    await usage.drain();
    upsert.mock.restore();
    assert.match(error.mock.calls[0].arguments[0], /write failed \(storage down\)/);
    await usage.drain();
    const rows = await getConnection().select('usage', { api_key: fingerprint('key-a') }, { order: ['hour', 'asc'] });
    assert.deepEqual(
      rows.map((r) => r.commands),
      [1, 2],
    );
    error.mock.restore();
  });
});
