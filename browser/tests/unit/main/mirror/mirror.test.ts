/**
 * Unit tests for the mirror run (src/main/mirror/mirror.ts): importing the logins
 * of the person's real browser, and telling them plainly how it went. The
 * capture, the storage seeding and the socket are fakes; timers are mocked.
 */
import { describe, it, beforeEach, afterEach, mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Mirror } from '../../../../src/main/mirror/mirror.ts';
import {
  MIRROR_ANSWER_TIMEOUT_MS,
  FULL_DISK_ACCESS,
  FULL_DISK_ACCESS_PANE,
  OPEN_ACCESS_SETTINGS,
  NOT_NOW,
} from '../../../../src/main/mirror/constants.ts';
import { startSentry } from '../../../../src/main/app/sentry.ts';
import { accountOf } from '../../../../src/main/app/saved-accounts.ts';
import { flush } from '../../support/fakes.cjs';

/** What a capture of Chrome with two profiles returns. */
const CAPTURED = {
  source: 'chrome',
  name: 'Chrome',
  userDataDir: '/chrome',
  device: { navigator: { platform: 'MacIntel' } },
  profiles: [
    { profile: 'Default', name: 'Work', lastUsed: true, cookies: [{ domain: '.a.test' }, { domain: 'b.test' }] },
    { profile: 'Profile 1', name: 'Home', lastUsed: false, cookies: [{ domain: 'a.test' }] },
  ],
};

/** Sentry integrations the desktop wires up; the fake SDK answers each with a stub. */
const INTEGRATIONS = [
  'sentryMinidump',
  'onUncaughtException',
  'onUnhandledRejection',
  'electronContext',
  'childProcess',
  'mainProcessSession',
  'preloadInjection',
  'linkedErrors',
  'dedupe',
  'normalizePaths',
  'functionToString',
];
/** Starts error reporting against a fake SDK and returns the errors it captured; stopped after the test. */
function captureReports(t: TestContext): unknown[] {
  const captured: unknown[] = [];
  const sdk: any = { init() {}, captureException: (error: unknown) => captured.push(error), IPCMode: { Classic: 1 } };
  for (const name of INTEGRATIONS) sdk[`${name}Integration`] = () => ({});
  const start = (dsn: string) => startSentry(sdk, { dsn, env: {}, release: 't', shellSession: () => ({}) as any });
  start('https://k@o1.ingest.sentry.io/2');
  t.after(() => start(''));
  return captured;
}

/** Leaves an import of `source` waiting for the account signed in now, as Open Settings does. */
function waitFor(ctx: any, source: string): void {
  Object.assign(ctx.config.values, { pendingImport: source, pendingImportAccount: accountOf(ctx.config.values) });
}

/**
 * A mirror whose first capture macOS refuses and whose later ones succeed; the access question is
 * answered with `answer`, and `ctx.activate()` brings Oya back to the front.
 */
function refusedOnce({ answer = OPEN_ACCESS_SETTINGS } = {}) {
  let calls = 0;
  const capture = mock.fn(async () => (calls++ ? CAPTURED : Promise.reject(new Error(FULL_DISK_ACCESS))));
  const made = mirrorWith({ capture });
  const ctx = made.ctx;
  ctx.asked = [];
  ctx.opened = [];
  let onActive = () => {};
  ctx.electron.dialog.showMessageBox = async (_win: unknown, options: any) => {
    ctx.asked.push(options ?? _win);
    return { response: answer };
  };
  ctx.electron.shell = { openExternal: async (url: string) => void ctx.opened.push(url) };
  ctx.electron.app = { once: (_event: string, fn: () => void) => (onActive = fn) };
  ctx.activate = () => onActive();
  return { ...made, capture };
}

/** A mirror over a fake context; `capture` answers the capture, `up` is whether the socket is ready. */
function mirrorWith({ capture = async (): Promise<any> => CAPTURED, up = true, libraryWarnings }: any = {}) {
  const ctx: any = {
    statuses: [],
    sent: [],
    reconnects: 0,
    config: { values: { apiKey: 'k' }, merge: (v: object) => Object.assign(ctx.config.values, v), save: () => {} },
    // Unless a test says otherwise, the person answers the switch question with Switch.
    electron: { dialog: { showMessageBox: async () => ({ response: 1 }) } },
    libraries: {},
  };
  ctx.library = { importInto: (partition: string, data: object) => (ctx.libraries[partition] = data) };
  ctx.shell = { send: (_channel: string, status: object) => ctx.statuses.push(status) };
  ctx.socket = {
    ready: up,
    isOpen: () => up,
    send: (message: object) => ctx.sent.push(message),
    disconnect: () => ctx.reconnects++,
    connect: () => {},
  };
  const seeded: unknown[][] = [];
  const readLibrary = (source: string, dir: string, profile: string, opened: object[] = []) => ({
    bookmarks: [{ url: `https://${source}.test/${profile}`, title: dir, time: 1 }, ...opened],
    history: [],
    ...(libraryWarnings ? { warnings: libraryWarnings } : {}),
  });
  const mirror = new Mirror(ctx, { capture, seed: (...args) => void seeded.push(args), readLibrary });
  return { ctx, mirror, seeded };
}

describe('Mirror', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    mock.method(console, 'log', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it('hands the bookmarks it opened from the encrypted files to the library, and never to the server', async () => {
    const opened = [{ url: 'https://sealed.test/', title: 'Sealed', time: 1 }];
    const capture = async () => ({
      ...CAPTURED,
      profiles: CAPTURED.profiles.map((p) => ({ ...p, bookmarks: opened })),
    });
    const { ctx, mirror } = mirrorWith({ capture });
    await mirror.reimport('chrome');
    await mirror.onOk({ personaIds: ['p-1', 'p-2'], defaultPersonaId: 'p-1' });
    const [library] = Object.values(ctx.libraries) as any[];
    assert.equal(library.bookmarks.at(-1).url, 'https://sealed.test/');
    assert.ok(!JSON.stringify(ctx.sent).includes('sealed.test'));
  });

  it("carries the library reader's warning to the import's final status", async () => {
    // Its own capture: the warning is added to the capture, and the shared one must stay clean for other tests.
    const capture = async () => ({ ...CAPTURED });
    const { ctx, mirror } = mirrorWith({ capture, libraryWarnings: ['Bookmarks were not imported.'] });
    await mirror.reimport('chrome');
    await mirror.onOk({ personaIds: ['p-1', 'p-2'], defaultPersonaId: 'p-1' });
    assert.deepEqual(ctx.statuses.at(-1).warnings, ['Bookmarks were not imported.']);
  });

  it('imports the chosen browser and says how many profiles and cookies came over', async () => {
    const capture = mock.fn(async () => CAPTURED);
    const { ctx, mirror, seeded } = mirrorWith({ capture });
    await mirror.reimport('chrome');
    assert.equal(capture.mock.calls[0].arguments[1], 'chrome');
    assert.deepEqual(ctx.statuses[0], { started: true });
    assert.equal(ctx.sent[0].type, 'mirror_persona');
    assert.equal(ctx.sent[0].profiles[0].name, 'Chrome · Work', 'named without an em-dash');
    await mirror.onOk({ personaIds: ['p-1', 'p-2'], defaultPersonaId: 'p-1' });
    const { at, ...done } = ctx.statuses.at(-1);
    assert.deepEqual(done, { done: true, source: 'Chrome', profiles: 2, cookies: 3, sites: 2 });
    assert.equal(typeof at, 'number');
    assert.deepEqual(seeded[0].slice(1), ['p-1', '/chrome', 'Default']);
    assert.equal(ctx.config.values.persona, 'p-1');
    assert.equal(ctx.reconnects, 1);
  });

  it("brings the default profile's bookmarks and history into the default persona's own library", async () => {
    const { ctx, mirror } = mirrorWith();
    await mirror.reimport('chrome');
    await mirror.onOk({ personaIds: ['p-1', 'p-2'], defaultPersonaId: 'p-2' });
    assert.deepEqual(Object.keys(ctx.libraries), ['persist:oya-p-2']);
    assert.equal(ctx.libraries['persist:oya-p-2'].bookmarks[0].url, 'https://chrome.test/Profile 1');
  });

  it('asks for Full Disk Access when macOS keeps the files private, and opens the setting on Open Settings', async () => {
    const { ctx, mirror } = refusedOnce();
    await mirror.reimport('edge');
    await flush();
    assert.equal(ctx.asked[0].message, 'Allow Oya Browser to read your other browser');
    assert.deepEqual(ctx.opened, [FULL_DISK_ACCESS_PANE]);
    assert.deepEqual(ctx.statuses.at(-1), { done: true, error: FULL_DISK_ACCESS });
    assert.equal(ctx.config.values.pendingImport, 'edge');
  });

  it('leaves everything as it was when the person answers Not now', async () => {
    const { ctx, mirror } = refusedOnce({ answer: NOT_NOW });
    await mirror.reimport('edge');
    await flush();
    assert.deepEqual(ctx.opened, []);
    assert.equal(ctx.config.values.pendingImport, undefined);
  });

  it('finishes the waiting import when the person comes back to Oya with access allowed', async () => {
    const { ctx, mirror, capture } = refusedOnce();
    await mirror.reimport('edge');
    await flush();
    ctx.activate();
    await flush();
    assert.deepEqual(
      capture.mock.calls.map((c: any) => c.arguments[1]),
      ['edge', 'edge'],
    );
    assert.equal(ctx.sent[0].type, 'mirror_persona');
    assert.equal(ctx.config.values.pendingImport, undefined);
  });

  it('finishes the waiting import on the next launch, after macOS made Oya quit and reopen', async () => {
    const capture = mock.fn(async () => CAPTURED);
    const { ctx, mirror } = mirrorWith({ capture });
    waitFor(ctx, 'edge');
    await mirror.maybeRun();
    assert.equal(capture.mock.calls[0].arguments[1], 'edge');
    assert.equal(ctx.sent[0].type, 'mirror_persona');
    assert.equal(ctx.config.values.pendingImport, undefined);
  });

  it('keeps the import waiting when the person comes back before macOS lets Oya read the files', async () => {
    let calls = 0;
    const { ctx, mirror } = refusedOnce({ answer: NOT_NOW });
    waitFor(ctx, 'edge');
    (mirror as any).capture = async () => (calls++ < 1 ? Promise.reject(new Error(FULL_DISK_ACCESS)) : CAPTURED);
    await mirror.maybeRun();
    await flush();
    assert.equal(ctx.config.values.pendingImport, 'edge');
    await mirror.maybeRun();
    assert.equal(ctx.sent[0].type, 'mirror_persona');
    assert.equal(ctx.config.values.pendingImport, undefined);
  });

  it('does not import again on the next sign-in after resuming a waiting import while pairing', async () => {
    const capture = mock.fn(async () => CAPTURED);
    const { ctx, mirror } = mirrorWith({ capture });
    waitFor(ctx, 'edge');
    mirror.importOnConnect = true;
    await mirror.maybeRun();
    assert.equal(mirror.importOnConnect, false);
  });

  it('never resumes a waiting import for another account that signed in since', async () => {
    const capture = mock.fn(async () => CAPTURED);
    const { ctx, mirror } = mirrorWith({ capture });
    waitFor(ctx, 'edge');
    ctx.config.values.apiKey = 'another-account';
    await mirror.maybeRun();
    assert.equal(capture.mock.calls.length, 0);
    assert.equal(ctx.config.values.pendingImport, undefined);
  });

  it('forgets a waiting import once the person starts another', async () => {
    const { ctx, mirror } = mirrorWith();
    waitFor(ctx, 'edge');
    await mirror.reimport('chrome');
    assert.equal(ctx.config.values.pendingImport, undefined);
  });

  it('keeps an expected Full Disk Access refusal out of error reports, but reports any other capture failure', async (t) => {
    const captured = captureReports(t);
    const refused = mirrorWith({ capture: async () => Promise.reject(new Error(FULL_DISK_ACCESS)) });
    refused.ctx.electron.shell = { openExternal: async () => {} };
    await refused.mirror.reimport('edge');
    assert.equal(captured.length, 0);
    const broken = mirrorWith({ capture: async () => Promise.reject(new Error('disk on fire')) });
    await broken.mirror.reimport('edge');
    assert.equal(captured.length, 1);
    assert.deepEqual(broken.ctx.statuses.at(-1), { done: true, error: 'disk on fire' });
  });

  it('remembers each finished import for the account page, the newest first, the last five only', async () => {
    const { ctx, mirror } = mirrorWith();
    ctx.config.values.imports = [1, 2, 3, 4, 5].map((n) => ({ source: `Old ${n}` }));
    await mirror.reimport('chrome');
    await mirror.onOk({ personaIds: ['p-1'], defaultPersonaId: 'p-1' });
    const { imports } = ctx.config.values;
    assert.deepEqual(
      imports.map((record) => record.source),
      ['Chrome', 'Old 1', 'Old 2', 'Old 3', 'Old 4'],
    );
    assert.deepEqual([imports[0].sites, imports[0].cookies, imports[0].at], [2, 3, ctx.statuses.at(-1).at]);
  });

  it('remembers nothing of an import the server refused', async () => {
    const { ctx, mirror } = mirrorWith();
    await mirror.reimport('chrome');
    mirror.onFailed({ error: 'no' });
    assert.equal(ctx.config.values.imports, undefined);
  });

  it('imports on the first sign-in after a pairing that asked for it, and only then', async () => {
    const capture = mock.fn(async () => CAPTURED);
    const { ctx, mirror } = mirrorWith({ capture });
    ctx.config.values.mirroredFrom = 'chrome';
    await mirror.maybeRun();
    assert.equal(capture.mock.callCount(), 0, 'already imported and not asked again');
    mirror.importOnConnect = true;
    await mirror.maybeRun();
    await mirror.maybeRun();
    assert.equal(capture.mock.callCount(), 1);
  });

  it('asks the person to connect first instead of importing into nothing', async () => {
    const capture = mock.fn(async () => CAPTURED);
    const { ctx, mirror } = mirrorWith({ capture, up: false });
    await mirror.reimport('chrome');
    assert.equal(capture.mock.callCount(), 0);
    assert.match(ctx.statuses.at(-1).error, /connect/i);
  });

  it('says why a capture failed, and lets it be tried again', async () => {
    const { ctx, mirror } = mirrorWith({
      capture: async () => Promise.reject(new Error('Chrome never opened its port')),
    });
    await mirror.reimport('chrome');
    assert.deepEqual(ctx.statuses.at(-1), { done: true, error: 'Chrome never opened its port' });
    assert.notEqual(ctx.config.values.mirroredFrom, 'none', 'a failure is not remembered as done');
  });

  it('says so when there is no browser, or no profile, to import', async () => {
    const { ctx, mirror } = mirrorWith({ capture: async () => null });
    await mirror.reimport();
    assert.deepEqual(ctx.statuses.at(-1), { done: true, empty: true });
  });

  it('gives up on a server that never answers, and ignores its answer if it comes late', async () => {
    const { ctx, mirror } = mirrorWith();
    await mirror.reimport('chrome');
    mock.timers.tick(MIRROR_ANSWER_TIMEOUT_MS);
    assert.match(ctx.statuses.at(-1).error, /did not answer/i);
    await mirror.onOk({ personaIds: ['p-1'], defaultPersonaId: 'p-1' });
    assert.equal(ctx.reconnects, 0);
  });

  it('asks before moving off the Default profile too, and names it when the person stays', async () => {
    const { ctx, mirror } = mirrorWith();
    const asked: any[] = [];
    ctx.electron.dialog = { showMessageBox: async (o: any) => (asked.push(o), { response: 0 }) };
    await mirror.reimport('chrome');
    await mirror.onOk({ personaIds: ['p-1'], defaultPersonaId: 'p-1' });
    assert.equal(asked.length, 1, 'asked once');
    assert.equal(asked[0].buttons[0], 'Stay on Default profile');
    assert.equal(ctx.config.values.persona, undefined, 'still on Default');
    assert.equal(ctx.reconnects, 0);
    assert.equal(ctx.statuses.at(-1).kept, 'Default profile');
  });

  it('asks before leaving another profile, and stays on it when the person says so', async () => {
    const { ctx, mirror } = mirrorWith();
    const asked: any[] = [];
    ctx.electron.dialog = { showMessageBox: async (o: any) => (asked.push(o), { response: 0 }) };
    Object.assign(ctx.config.values, { persona: 'm-firefox', profileName: 'Firefox · default' });
    await mirror.reimport('chrome');
    await mirror.onOk({ personaIds: ['p-1'], defaultPersonaId: 'p-1' });
    assert.deepEqual(asked[0].buttons, ['Stay on Firefox · default', 'Switch to Chrome · Work']);
    assert.equal(asked[0].defaultId, 0, 'Enter stays');
    assert.equal(asked[0].cancelId, 0, 'Escape stays');
    assert.equal(ctx.config.values.persona, 'm-firefox');
    assert.equal(ctx.reconnects, 0);
    assert.equal(ctx.statuses.at(-1).kept, 'Firefox · default');
  });

  it('switches to the imported profile when the person chooses it', async () => {
    const { ctx, mirror } = mirrorWith();
    ctx.electron.dialog = { showMessageBox: async () => ({ response: 1 }) };
    Object.assign(ctx.config.values, { persona: 'm-firefox', profileName: 'Firefox · default' });
    await mirror.reimport('chrome');
    await mirror.onOk({ personaIds: ['p-1'], defaultPersonaId: 'p-1' });
    assert.equal(ctx.config.values.persona, 'p-1');
    assert.equal(ctx.reconnects, 1);
    assert.equal(ctx.statuses.at(-1).kept, undefined);
  });

  it('refreshes the profile in use without asking when the import is of that same profile', async () => {
    const { ctx, mirror } = mirrorWith();
    ctx.electron.dialog = { showMessageBox: async () => assert.fail('must not ask') };
    Object.assign(ctx.config.values, { persona: 'p-1', profileName: 'Chrome · Work' });
    await mirror.reimport('chrome');
    await mirror.onOk({ personaIds: ['p-1'], defaultPersonaId: 'p-1' });
    assert.equal(ctx.reconnects, 1);
  });

  it("reports the server's refusal", async () => {
    const { ctx, mirror } = mirrorWith();
    await mirror.reimport('chrome');
    mirror.onFailed({ error: 'At most 8 profiles per import' });
    assert.deepEqual(ctx.statuses.at(-1), { done: true, error: 'At most 8 profiles per import' });
    await flush();
  });
});
