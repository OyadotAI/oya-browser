/**
 * Unit tests for src/main/mirror/firefox.ts: Firefox cookies come back in the pool's
 * slim shape with millisecond expiry converted to seconds, and the profile
 * Firefox actually uses is the install default, not the legacy Default=1 flag.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { slimFirefox, firefoxProfile, readFirefoxCookies } from '../../../../src/main/mirror/firefox.ts';
import { FULL_DISK_ACCESS } from '../../../../src/main/mirror/constants.ts';
import { asPlatform } from '../../support/platform.ts';

describe('slimFirefox', () => {
  it('converts millisecond expiry to seconds and maps sameSite and flags', () => {
    const c = slimFirefox({
      name: 's',
      value: 'v',
      host: '.google.com',
      path: '/',
      expiry: 1810307372724,
      isSecure: 1,
      isHttpOnly: 1,
      sameSite: 1,
    });
    assert.deepEqual(c, {
      name: 's',
      value: 'v',
      domain: '.google.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      hostOnly: false,
      expirationDate: 1810307372,
    });
  });

  it("maps Firefox's explicit None to None on a secure cookie, and leaves it unspecified on an insecure one", () => {
    const row = { name: 'li_at', value: '1', host: '.linkedin.com', path: '/', expiry: 0, isHttpOnly: 0, sameSite: 0 };
    assert.equal(slimFirefox({ ...row, isSecure: 1 }).sameSite, 'None');
    assert.equal(slimFirefox({ ...row, isSecure: 0 }).sameSite, 'unspecified', 'Chromium refuses an insecure None');
  });

  it('marks a bare host as host-only and leaves an unknown sameSite unspecified', () => {
    const c = slimFirefox({
      name: 'x',
      value: '1',
      host: 'mail.example.com',
      path: '/',
      expiry: 0,
      isSecure: 0,
      isHttpOnly: 0,
      sameSite: 256,
    });
    assert.equal(c.hostOnly, true);
    assert.equal(c.sameSite, 'unspecified');
    assert.equal('expirationDate' in c, false);
  });
});

describe('firefoxProfile', () => {
  /** Writes a profiles.ini into a fresh temp Firefox dir and returns the dir. */
  const withIni = (text: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oya-ffp-'));
    fs.writeFileSync(path.join(dir, 'profiles.ini'), text);
    return dir;
  };

  it("uses the install's default profile over the legacy Default=1 flag", () => {
    const dir = withIni(
      '[Profile1]\nPath=Profiles/legacy.default\nDefault=1\n\n[Profile0]\nPath=Profiles/real.default-release\n\n[Install1]\nDefault=Profiles/real.default-release\n',
    );
    assert.equal(firefoxProfile(dir), path.join(dir, 'Profiles/real.default-release'));
  });

  it('falls back to the legacy default when there is no install section', () => {
    const dir = withIni('[Profile0]\nPath=Profiles/only.default\nDefault=1\n');
    assert.equal(firefoxProfile(dir), path.join(dir, 'Profiles/only.default'));
  });
});

describe('readFirefoxCookies', () => {
  it('explains a macOS privacy refusal as Full Disk Access and removes its scratch copy', (t) => {
    asPlatform(t, 'darwin');
    const original = fs.mkdtempSync;
    const created: string[] = [];
    t.mock.method(fs, 'mkdtempSync', (prefix: string) => {
      const dir = original(prefix);
      created.push(dir);
      return dir;
    });
    t.mock.method(fs, 'existsSync', () => true);
    t.mock.method(fs, 'cpSync', () => {
      throw Object.assign(new Error('EPERM: operation not permitted, copyfile'), { code: 'EPERM' });
    });
    assert.throws(() => readFirefoxCookies('/profile'), { message: FULL_DISK_ACCESS });
    t.mock.restoreAll();
    assert.equal(fs.existsSync(created[0]), false);
  });

  const SCHEMA =
    "CREATE TABLE moz_cookies (originAttributes TEXT NOT NULL DEFAULT '', name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER);";
  /** One cookie row, first-party unless `origin` names its partition or container. */
  const insert = (name: string, origin = '', value = 'v') =>
    `INSERT INTO moz_cookies VALUES ('${origin}', '${name}', '${value}', '.site.test', '/', 0, 1, 1, 1);`;

  it('reads only the first-party jar: a copy kept inside another site or a container never replaces it', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oya-ff-part-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const rows = [
      insert('bcookie', '', 'mine'),
      insert('bcookie', '^partitionKey=(https,prnewswire.com)', 'theirs'),
      insert('only-partitioned', '^partitionKey=(https,other.test)'),
      insert('container', '^userContextId=2'),
    ];
    try {
      execFileSync('sqlite3', [path.join(dir, 'cookies.sqlite'), `${SCHEMA} ${rows.join(' ')}`], { stdio: 'ignore' });
    } catch {
      return t.skip('no sqlite3 on this machine');
    }
    assert.deepEqual(
      readFirefoxCookies(dir).map((c) => [c.name, c.value]),
      [['bcookie', 'mine']],
    );
  });

  it('reads the newest logins too: those a running Firefox still holds in its write-ahead log', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oya-ff-wal-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const [live, db] = ['live.sqlite', 'cookies.sqlite'].map((name) => path.join(dir, name));
    // The files are copied while the connection is still open, as they are under a running
    // Firefox: the second row is then only in the -wal file. Closing would fold it into the database.
    const sql = `PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ${SCHEMA} ${insert('old')} PRAGMA wal_checkpoint(TRUNCATE); ${insert('fresh-login')}`;
    try {
      execFileSync('sqlite3', [live, sql, `.shell cp ${live} ${db}`, `.shell cp ${live}-wal ${db}-wal`], {
        stdio: 'ignore',
      });
    } catch {
      return t.skip('no sqlite3 on this machine');
    }
    const names = readFirefoxCookies(dir).map((c) => c.name);
    assert.deepEqual(names.sort(), ['fresh-login', 'old']);
  });
});
