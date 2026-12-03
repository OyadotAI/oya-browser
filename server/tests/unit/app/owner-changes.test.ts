/**
 * Unit tests for owner changes (src/app/owner-changes.ts): a changed owner is
 * dropped from this replica's caches at once, broadcast to the others only on
 * Postgres, and a listener that is lost is opened again.
 */
import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ownDataDir, restoreEnv } from '../support/data-dir.ts';

ownDataDir('oya-owner-changes-');
const changes = await import('../../../src/app/owner-changes.ts');
const { container } = await import('../../../src/app/container.ts');
const { closePgPool } = await import('../../../src/platform/storage/index.ts');
const { OWNER_LISTEN_RETRY_MS } = await import('../../../src/app/constants.ts');
const usage = await import('../../../src/platform/usage.ts');

const PROJECT = `prj_${'b'.repeat(24)}`;
const saved = { storage: process.env.OYA_STORAGE, url: process.env.DATABASE_URL };

/** Points storage at a Postgres that is never reached. */
function onPostgres() {
  process.env.OYA_STORAGE = 'postgres';
  process.env.DATABASE_URL = 'postgres://unused/db';
}

afterEach(async () => {
  await changes.stopOwnerChanges();
  mock.restoreAll();
  mock.timers.reset();
  restoreEnv('OYA_STORAGE', saved.storage);
  restoreEnv('DATABASE_URL', saved.url);
  await closePgPool();
});

describe('ownerChanged', () => {
  it('drops this replica’s paid flag for the project, and broadcasts nothing on SQLite', async () => {
    const query = mock.method(pg.Pool.prototype, 'query', async () => ({ rows: [] }));
    container.billing.entitlements.paidKeys.add(`${'b'.repeat(24)}rest`);
    await changes.ownerChanged(PROJECT);
    assert.equal(container.billing.entitlements.paidKeys.size, 0);
    assert.equal(query.mock.callCount(), 0);
  });

  it('tells the other replicas on Postgres, and only logs a broadcast that failed', async () => {
    onPostgres();
    const query = mock.method(pg.Pool.prototype, 'query', async () => {
      throw new Error('down');
    });
    const logged = mock.method(console, 'error', () => {});
    await changes.ownerChanged(PROJECT);
    assert.deepEqual(query.mock.calls[0].arguments, ['SELECT pg_notify($1, $2)', ['oya_owner_changed', PROJECT]]);
    assert.equal(logged.mock.callCount(), 1);
  });
});

describe('startOwnerChanges', () => {
  it('listens on Postgres, and opens the listener again after it is lost', async () => {
    onPostgres();
    mock.timers.enable({ apis: ['setInterval'] });
    const clients: pg.Client[] = [];
    mock.method(pg.Client.prototype, 'connect', async function (this: pg.Client) {
      clients.push(this);
    });
    mock.method(pg.Client.prototype, 'query', async () => ({ rows: [] }));
    mock.method(pg.Client.prototype, 'end', async function (this: pg.Client) {
      this.emit('end');
    });
    changes.startOwnerChanges();
    await new Promise((resolve) => setImmediate(resolve));
    clients[0].emit('end');
    mock.timers.tick(OWNER_LISTEN_RETRY_MS);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(clients.length, 2);
  });

  it('reads every cached owner again each time the listener opens, since broadcasts were lost while it was down', async () => {
    onPostgres();
    mock.timers.enable({ apis: ['setInterval'] });
    const clients: pg.Client[] = [];
    mock.method(pg.Client.prototype, 'connect', async function (this: pg.Client) {
      clients.push(this);
    });
    mock.method(pg.Client.prototype, 'query', async () => ({ rows: [] }));
    const reads: string[] = [];
    usage.setOwnerResolver(async (digest) => (reads.push(digest), 'user-1'), 60_000);
    usage.billTo('key-resync', 'user-1');
    changes.startOwnerChanges();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads.length, 1, 'read again once the listener opened');
    clients[0].emit('end');
    mock.timers.tick(OWNER_LISTEN_RETRY_MS);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads.length, 2, 'and again when it reopened');
  });

  it('opens no listener on SQLite', () => {
    const connect = mock.method(pg.Client.prototype, 'connect', async () => {});
    changes.startOwnerChanges();
    assert.equal(connect.mock.callCount(), 0);
  });
});
