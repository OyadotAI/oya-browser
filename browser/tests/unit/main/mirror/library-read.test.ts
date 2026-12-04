/**
 * Unit tests for reading another browser's bookmarks and history from its files:
 * a Chromium profile's Bookmarks JSON and History database, and Firefox's
 * places.sqlite, built here with the system's sqlite3 as those browsers lay them out.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  ENCRYPTED_BOOKMARKS_WARNING,
  readLibrary,
  readLibraryDetailed,
  sealedBookmarks,
} from '../../../../src/main/mirror/library-read.ts';
import { startSentry } from '../../../../src/main/app/sentry.ts';
import { createCipheriv } from 'node:crypto';
import { openValue } from '../../../../src/main/mirror/chromium.ts';

/** 2026-01-01T00:00:00Z in epoch milliseconds. */
const AT = Date.UTC(2026, 0, 1);
/** The same moment in Chromium's microseconds since 1601. */
const WEBKIT = (AT + 11_644_473_600_000) * 1000;

/** What a Chromium profile with nothing to import reads as: no entries, nothing to say, no fault. */
const EMPTY = { bookmarks: [], history: [], warnings: [], failed: false };

/** A Chromium bookmark file holding one page. */
const bookmarkFile = (url: string): string =>
  JSON.stringify({ roots: { bookmark_bar: { type: 'url', url, name: 'Page', date_added: String(WEBKIT) } } });

/** A scratch user-data folder whose Default profile holds `files`, removed after the test. */
function chromeProfile(t: { after(fn: () => void): void }, files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oya-libtest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Default'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, 'Default', name), text);
  return root;
}

/** A fresh directory with `sql` run into the SQLite file `name` inside `sub`. */
function profileWith(sub: string, name: string, sql: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oya-libtest-'));
  fs.mkdirSync(path.join(dir, sub), { recursive: true });
  execFileSync('sqlite3', [path.join(dir, sub, name), sql]);
  return dir;
}

it("reads a Chromium profile's bookmarks from every folder, and its visits newest first", () => {
  const dir = profileWith(
    'Default',
    'History',
    `CREATE TABLE urls(url, title, last_visit_time, hidden);
     INSERT INTO urls VALUES ('https://old.test/', 'Old', ${WEBKIT - 1000}, 0), ('https://new.test/', NULL, ${WEBKIT}, 0), ('https://hid.test/', 'H', ${WEBKIT}, 1);`,
  );
  const folder = {
    type: 'folder',
    children: [{ type: 'url', name: 'Deep', url: 'https://deep.test/', date_added: String(WEBKIT) }],
  };
  const roots = { bookmark_bar: { type: 'folder', children: [folder] }, other: { type: 'folder', children: [] } };
  fs.writeFileSync(path.join(dir, 'Default', 'Bookmarks'), JSON.stringify({ roots }));
  const library = readLibrary('chrome', dir, 'Default');
  assert.deepEqual(library.bookmarks, [{ url: 'https://deep.test/', title: 'Deep', time: AT }]);
  assert.deepEqual(
    library.history.map((e) => [e.url, e.title]),
    [
      ['https://new.test/', 'https://new.test/'],
      ['https://old.test/', 'Old'],
    ],
  );
  assert.equal(library.history[0].time, AT);
});

it("reads Firefox's bookmarks and visits from places.sqlite, through profiles.ini", () => {
  const dir = profileWith(
    'abc.default-release',
    'places.sqlite',
    `CREATE TABLE moz_places(id, url, title, last_visit_date, hidden);
     CREATE TABLE moz_bookmarks(id, type, fk, title, dateAdded);
     INSERT INTO moz_places VALUES (1, 'https://fx.test/', 'Fx', ${AT * 1000}, 0), (2, 'https://never.test/', 'N', NULL, 0);
     INSERT INTO moz_bookmarks VALUES (1, 1, 1, 'Saved', ${AT * 1000}), (2, 2, NULL, 'Folder', 0);`,
  );
  fs.writeFileSync(path.join(dir, 'profiles.ini'), '[Profile0]\nPath=abc.default-release\nDefault=1\n');
  const library = readLibrary('firefox', dir, 'default');
  assert.deepEqual(library.bookmarks, [{ url: 'https://fx.test/', title: 'Saved', time: AT }]);
  assert.deepEqual(library.history, [{ url: 'https://fx.test/', title: 'Fx', time: AT }]);
});

it("reads Safari's bookmarks without the reading list, and its visits from History.db", (t) => {
  const dir = profileWith(
    '.',
    'History.db',
    `CREATE TABLE history_items(id, url); CREATE TABLE history_visits(history_item, visit_time, title);
     INSERT INTO history_items VALUES (1, 'https://sa.test/');
     INSERT INTO history_visits VALUES (1, ${AT / 1000 - 978_307_200 - 60}, 'Earlier'), (1, ${AT / 1000 - 978_307_200}, 'Latest');`,
  );
  const leaf = (url: string, title: string) => ({
    WebBookmarkType: 'WebBookmarkTypeLeaf',
    URLString: url,
    URIDictionary: { title },
  });
  const tree = {
    Children: [
      { Title: 'BookmarksBar', Children: [{ Children: [leaf('https://bar.test/', 'Bar')] }] },
      { Title: 'com.apple.ReadingList', Children: [leaf('https://later.test/', 'Later')] },
    ],
  };
  const json = path.join(dir, 'Bookmarks.json');
  fs.writeFileSync(json, JSON.stringify(tree));
  try {
    execFileSync('plutil', ['-convert', 'binary1', '-o', path.join(dir, 'Bookmarks.plist'), json], { stdio: 'ignore' });
  } catch {
    return t.skip('Safari is read on macOS only: no plutil here');
  }
  const library = readLibrary('safari', dir, 'default');
  assert.deepEqual(
    library.bookmarks.map((e) => [e.url, e.title]),
    [['https://bar.test/', 'Bar']],
  );
  assert.deepEqual(library.history, [{ url: 'https://sa.test/', title: 'Latest', time: AT }]);
});

it('reads nothing, without failing, from a profile with no bookmarks or history files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oya-libtest-'));
  assert.deepEqual(readLibrary('chrome', dir, 'Default'), EMPTY);
  assert.deepEqual(readLibrary('firefox', dir, 'default'), { bookmarks: [], history: [] });
});

it("reads the signed-in account's bookmarks when the profile has no Bookmarks file, in both imports", (t) => {
  const root = chromeProfile(t, { AccountBookmarks: bookmarkFile('https://account.test/') });
  for (const read of [readLibrary('chrome', root, 'Default'), readLibraryDetailed(root, 'Default')])
    assert.deepEqual([read.bookmarks.map((b) => b.url), read.warnings], [['https://account.test/'], []]);
});

it('a malformed AccountBookmarks keeps the bookmarks read from Bookmarks', (t) => {
  const root = chromeProfile(t, { Bookmarks: bookmarkFile('https://local.test/'), AccountBookmarks: 'not json' });
  assert.equal(readLibrary('chrome', root, 'Default').bookmarks.length, 1);
  const detailed = readLibraryDetailed(root, 'Default');
  assert.equal(detailed.bookmarks.length, 1);
  assert.deepEqual([detailed.failed, detailed.warnings.length], [true, 1]);
  assert.match(detailed.warnings[0], /Account bookmarks could not be read/);
});

it('says so, and reports it once per read, when bookmarks exist only encrypted; that is not a failure', (t) => {
  const captured = sentryCaptures(t);
  const root = chromeProfile(t, { EncryptedAccountBookmarks2: 'v10 sealed' });
  const expected = { bookmarks: [], history: [], warnings: [ENCRYPTED_BOOKMARKS_WARNING], failed: false };
  assert.deepEqual(readLibraryDetailed(root, 'Default'), expected);
  assert.deepEqual(readLibrary('chrome', root, 'Default'), expected);
  assert.deepEqual(
    captured.map(({ hint }) => hint.tags.part),
    ['bookmarks-encrypted', 'bookmarks-encrypted'],
  );
});

/** `text` sealed the way Chromium seals on macOS: v10, then AES-128-CBC under `key` with an IV of spaces. */
function sealed(text: string, key: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(key.length, ' '));
  return Buffer.concat([Buffer.from('v10'), cipher.update(text), cipher.final()]);
}
/** A storage key, and the opener an import holding it would pass. */
const KEY = Buffer.alloc(16, 7);
const open = (key: Buffer) => (file: Buffer) => openValue(file.toString('hex'), key, false);

it('opens the encrypted bookmark files with the storage key, and then says nothing about encryption', (t) => {
  const captured = sentryCaptures(t);
  const root = chromeProfile(t, {});
  const file = path.join(root, 'Default', 'EncryptedAccountBookmarks2');
  fs.writeFileSync(file, sealed(bookmarkFile('https://sealed.test/'), KEY));
  const opened = sealedBookmarks(path.join(root, 'Default'), open(KEY));
  assert.deepEqual(
    opened.map((b) => b.url),
    ['https://sealed.test/'],
  );
  const read = readLibrary('chrome', root, 'Default', opened);
  assert.deepEqual([read.bookmarks.length, read.warnings], [1, []]);
  assert.equal(captured.length, 0);
});

it('a sealed file the key does not open is reported under its own tag and the person is still told', (t) => {
  const captured = sentryCaptures(t);
  const root = chromeProfile(t, {});
  fs.writeFileSync(path.join(root, 'Default', 'EncryptedBookmarks2'), sealed(bookmarkFile('https://x.test/'), KEY));
  const opened = sealedBookmarks(path.join(root, 'Default'), open(Buffer.alloc(16, 9)));
  assert.deepEqual(opened, []);
  assert.deepEqual(readLibrary('chrome', root, 'Default', opened).warnings, [ENCRYPTED_BOOKMARKS_WARNING]);
  assert.deepEqual(
    captured.map(({ hint }) => hint.tags.part),
    ['bookmarks-sealed', 'bookmarks-encrypted'],
  );
  assert.equal(captured[0].error.message, 'Sealed bookmarks could not be opened');
});

it('keeps quiet about an encrypted copy when the readable file gave bookmarks', (t) => {
  const captured = sentryCaptures(t);
  const root = chromeProfile(t, { Bookmarks: bookmarkFile('https://local.test/'), EncryptedBookmarks2: 'v10' });
  assert.deepEqual(readLibraryDetailed(root, 'Default').warnings, []);
  assert.equal(captured.length, 0);
});

it('refuses a linked AccountBookmarks in a library import', (t) => {
  const root = chromeProfile(t, { outside: bookmarkFile('https://outside.test/') });
  fs.symlinkSync(path.join(root, 'Default', 'outside'), path.join(root, 'Default', 'AccountBookmarks'));
  const detailed = readLibraryDetailed(root, 'Default');
  assert.deepEqual(detailed.bookmarks, []);
  assert.match(detailed.warnings.join(' '), /Account bookmarks could not be read/);
});

it('a corrupt history database preserves readable bookmarks and reports only that failed part', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oya-partial-library-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Default'));
  fs.writeFileSync(
    path.join(root, 'Default', 'Bookmarks'),
    JSON.stringify({
      roots: {
        bookmark_bar: { type: 'url', url: 'https://example.com/', name: 'Example', date_added: String(WEBKIT) },
      },
    }),
  );
  fs.writeFileSync(path.join(root, 'Default', 'History'), 'not a database');
  const result = readLibraryDetailed(root, 'Default');
  assert.equal(result.bookmarks.length, 1);
  assert.deepEqual(result.history, []);
  assert.match(result.warnings.join(' '), /History could not be read/);
  assert(!result.warnings.join(' ').includes(root));
});
it('an empty profile is distinguishable from unreadable content and linked files are refused', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oya-empty-library-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Default'));
  assert.deepEqual(readLibraryDetailed(root, 'Default'), EMPTY);
  fs.writeFileSync(path.join(root, 'outside'), '{}');
  fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'Default', 'Bookmarks'));
  assert.match(readLibraryDetailed(root, 'Default').warnings.join(' '), /Bookmarks could not be read/);
});

/** What Sentry was sent during a test, through a stub SDK that is switched off again afterwards. */
function sentryCaptures(t: { after(fn: () => void): void }): any[] {
  const captured: any[] = [];
  const sdk: any = { init() {}, captureException: (error: unknown, hint: unknown) => captured.push({ error, hint }) };
  for (const name of [
    'sentryMinidump',
    'onUncaughtException',
    'onUnhandledRejection',
    'electronContext',
    'childProcess',
  ])
    sdk[`${name}Integration`] = () => ({});
  for (const name of [
    'mainProcessSession',
    'preloadInjection',
    'linkedErrors',
    'dedupe',
    'normalizePaths',
    'functionToString',
  ])
    sdk[`${name}Integration`] = () => ({});
  sdk.IPCMode = { Classic: 1 };
  startSentry(sdk, { dsn: 'https://k@o1.ingest.sentry.io/2', env: {}, release: 't', shellSession: () => ({}) as any });
  t.after(() => startSentry(sdk, { dsn: '', env: {}, release: 't', shellSession: () => ({}) as any }));
  return captured;
}

it('reports the real cause of an unreadable part, while the person sees the plain warning', (t) => {
  const captured = sentryCaptures(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oya-report-library-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Default'));
  // A profile with no files is an empty library: nothing about it is reported.
  assert.deepEqual(readLibrary('chrome', root, 'Default'), EMPTY);
  assert.equal(captured.length, 0);
  fs.writeFileSync(path.join(root, 'Default', 'History'), 'not a database');
  assert.match(readLibraryDetailed(root, 'Default').warnings.join(' '), /History could not be read/);
  assert.equal(captured.length, 1);
  const [{ error, hint }] = captured as any;
  assert.match(String(error.message), /not a database/);
  assert.deepEqual(hint.tags, { area: 'import-library', part: 'History' });
});
