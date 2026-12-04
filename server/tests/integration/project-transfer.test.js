#!/usr/bin/env node
/**
 * Project transfer across two real replicas on one Postgres, signed in through
 * real Supabase Auth: the owner offers on one replica, the recipient accepts on
 * the other, and the first replica stops naming the old owner at once, not
 * after its cache expires, because the change is broadcast over NOTIFY.
 *
 * A unit test cannot catch this: it runs one process, whose caches are the
 * ones it just cleared. Here each replica is its own process with its own.
 *
 * Needs a database with the migrations applied and a Supabase Auth to sign up
 * against, and OYA_TEST_LIVE=1 so the hermetic preload leaves them alone:
 *   OYA_TEST_LIVE=1 OYA_STORAGE=postgres DATABASE_URL=postgres://... \
 *     SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_KEY=... \
 *     node --import ./tests/support/hermetic.js --test tests/integration/project-transfer.test.js
 * Skips without them.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const live = Boolean(
  process.env.OYA_TEST_LIVE && process.env.DATABASE_URL && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY,
);
/** How long a replica gets to answer /readyz. */
const READY_MS = 60_000;
/** Pause between readiness polls. */
const POLL_MS = 250;
/** The longest a broadcast may take to reach the other replica: far below the 60 s cache TTL it beats. */
const BROADCAST_MS = 5_000;

/** A free local port. */
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** Starts one replica on its own port and data folder, sharing the database; resolves its base URL once ready. */
async function replica(started) {
  const port = await freePort();
  const child = spawn(process.execPath, ['src/index.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: {
      ...process.env,
      PORT: String(port),
      OYA_STORAGE: 'postgres',
      OYA_DATA_DIR: mkdtempSync(join(tmpdir(), 'oya-transfer-replica-')),
      OYA_PROFILE_SECRET: process.env.OYA_PROFILE_SECRET || 'd'.repeat(64),
      OYA_UI_MODE: '',
      STRIPE_SECRET_KEY: '',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  started.push(child);
  const base = `http://127.0.0.1:${port}/api`;
  for (const until = Date.now() + READY_MS; Date.now() < until; await pause(POLL_MS))
    if ((await fetch(`http://127.0.0.1:${port}/readyz`).catch(() => null))?.ok) return base;
  throw new Error(`replica on ${port} did not get ready`);
}

/** Waits `ms`. */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One JSON call (POST with a body, else `method`); answers `{ status, body }`. */
async function call(base, path, token, body, method = 'GET') {
  const res = await fetch(base + path, {
    method: body ? 'POST' : method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

/** Signs a fresh person up and answers their account token and email. */
async function person(base, name) {
  const email = `${name}+${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
  const { body } = await call(base, '/auth/signup', null, { email, password: 'transfer-test-1' });
  assert.ok(body.access_token, `signed up ${name}`);
  return { token: body.access_token, email };
}

/** Polls whoami on `base` with `key` until it names `email`, or the deadline passes; answers what it last named. */
async function ownerSeen(base, key, email, deadline) {
  let named;
  for (; Date.now() < deadline; await pause(POLL_MS)) {
    named = (await call(base, '/auth/whoami', key)).body.email;
    if (named === email) break;
  }
  return named;
}

describe(
  'project transfer across replicas',
  { skip: !live && 'needs OYA_TEST_LIVE, DATABASE_URL and Supabase' },
  () => {
    const started = [];
    let r1, r2, alice, bob, key, project;

    before(async () => {
      [r1, r2] = await Promise.all([replica(started), replica(started)]);
      [alice, bob] = await Promise.all([person(r1, 'alice'), person(r1, 'bob')]);
      const made = await call(r1, '/auth/keys', alice.token, { label: 'Transfer test' });
      ({ key, project } = made.body);
    });

    after(async () => {
      for (const child of started) child.kill();
      await Promise.all(started.map((child) => once(child, 'close')));
    });

    it('refuses everyone but the owner, and the owner’s own code', async () => {
      assert.equal((await call(r1, `/auth/projects/${project}/transfer`, bob.token, {})).status, 404);
      const { body } = await call(r1, `/auth/projects/${project}/transfer`, alice.token, {});
      const self = await call(r2, '/auth/projects/transfer/accept', alice.token, { code: body.code });
      assert.equal(self.body.code, 'transfer_to_self');
      const cancelled = await call(r1, `/auth/projects/${project}/transfer`, alice.token, undefined, 'DELETE');
      assert.equal(cancelled.status, 200);
      const spent = await call(r2, '/auth/projects/transfer/preview', bob.token, { code: body.code });
      assert.equal(spent.body.code, 'invalid_transfer', 'a cancelled code stops working');
    });

    it('accepted on one replica, the other names the new owner at once and the key follows', async () => {
      assert.equal((await call(r1, '/auth/whoami', key)).body.email, alice.email, 'r1 has the old owner cached');
      const { body: offer } = await call(r1, `/auth/projects/${project}/transfer`, alice.token, {});
      const preview = await call(r2, '/auth/projects/transfer/preview', bob.token, { code: offer.code });
      assert.equal(preview.body.fromEmail, alice.email);
      const accepted = await call(r2, '/auth/projects/transfer/accept', bob.token, { code: offer.code });
      assert.deepEqual(accepted.body, { project, name: 'Transfer test' });
      assert.equal(await ownerSeen(r1, key, bob.email, Date.now() + BROADCAST_MS), bob.email);
    });

    it('leaves the old owner an administrator who sees where it went, and spends the code', async () => {
      const mine = (await call(r1, '/auth/projects', alice.token)).body.find((p) => p.id === project);
      assert.deepEqual(mine, {
        id: project,
        name: 'Transfer test',
        role: 'administrator',
        owner: false,
        transferredTo: bob.email,
      });
      const theirs = (await call(r2, '/auth/projects', bob.token)).body.find((p) => p.id === project);
      assert.equal(theirs.owner, true);
      assert.equal((await call(r1, `/auth/projects/${project}/transfer`, alice.token, {})).status, 404);
    });
  },
);
