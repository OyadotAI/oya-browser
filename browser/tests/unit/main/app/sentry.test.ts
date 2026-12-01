/**
 * Unit tests for the desktop's error reporting (src/main/app/sentry.ts): when it starts, what it is told to collect
 * and where its renderer side goes, and that a handled failure reaches it with its real cause.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { reportError, reporting, sentryOptions, startSentry } from '../../../../src/main/app/sentry.ts';

/** A stand-in SDK that records init() and captureException(), and names each integration it makes. */
function fakeSdk(): any {
  const named = (name: string) => () => ({ name });
  const sdk: any = { inits: [], captured: [], IPCMode: { Classic: 1, Protocol: 2, Both: 3 } };
  sdk.init = (options: unknown) => sdk.inits.push(options);
  sdk.captureException = (error: unknown, hint: unknown) => sdk.captured.push({ error, hint });
  for (const key of ['sentryMinidump', 'onUncaughtException', 'onUnhandledRejection', 'electronContext'])
    sdk[`${key}Integration`] = named(key);
  for (const key of ['childProcess', 'mainProcessSession', 'preloadInjection', 'linkedErrors', 'dedupe'])
    sdk[`${key}Integration`] = named(key);
  for (const key of ['normalizePaths', 'functionToString']) sdk[`${key}Integration`] = named(key);
  return sdk;
}

/** The shell's session, as the composition root hands it over. */
const SHELL = { name: 'default' } as any;
/** A setup that may report. */
const SETUP = { dsn: 'https://key@o1.ingest.sentry.io/2', env: {}, release: '1.2.3', shellSession: () => SHELL };

describe('desktop error reporting', () => {
  let sdk: any;
  beforeEach(() => {
    sdk = fakeSdk();
    startSentry(sdk, { ...SETUP, dsn: '' });
  });

  it('stays off in a build without a DSN: open-source and self-hosted builds send nothing', () => {
    assert.equal(startSentry(sdk, { ...SETUP, dsn: '' }), false);
    reportError(new Error('x'), { area: 'test' });
    assert.deepEqual([sdk.inits.length, sdk.captured.length, reporting()], [0, 0, false]);
  });

  it('stays off in a governed browser, whose operator decides what leaves it', () => {
    assert.equal(startSentry(sdk, { ...SETUP, env: { OYA_GOVERNANCE: '{}' } }), false);
    assert.equal(sdk.inits.length, 0);
  });

  it('starts with this build’s DSN and release when allowed', () => {
    assert.equal(startSentry(sdk, SETUP), true);
    const [options] = sdk.inits;
    assert.deepEqual(
      [options.dsn, options.release, options.environment, reporting()],
      [SETUP.dsn, '1.2.3', 'desktop', true],
    );
  });

  it('reaches only the shell: classic IPC, the default session, and no integration that attaches to pages', () => {
    const options: any = sentryOptions(sdk, SETUP);
    assert.equal(options.ipcMode, 1);
    assert.deepEqual(options.getSessions(), [SHELL]);
    assert.deepEqual(
      [options.getRendererName({ session: SHELL }), options.getRendererName({ session: {} })],
      ['shell', undefined],
    );
    assert.equal(options.defaultIntegrations, false);
    const names = options.integrations.map((i: any) => i.name);
    for (const banned of ['rendererEventLoopBlock', 'electronBreadcrumbs', 'electronNet', 'console', 'screenshots'])
      assert.ok(!names.includes(banned), banned);
    assert.ok(names.includes('sentryMinidump'));
  });

  it('collects nothing personal and keeps the app’s own handler for uncaught errors', () => {
    const options: any = sentryOptions(sdk, SETUP);
    assert.deepEqual([options.dataCollection.cookies, options.dataCollection.userInfo], [false, false]);
    assert.equal(options.beforeBreadcrumb({ category: 'ui.click' }), null);
    assert.equal(typeof options.onFatalError, 'function');
  });

  it('reports a handled failure with its real cause and where it happened', () => {
    startSentry(sdk, SETUP);
    const cause = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    reportError(cause, { area: 'import-library', part: 'History' });
    assert.deepEqual(sdk.captured, [{ error: cause, hint: { tags: { area: 'import-library', part: 'History' } } }]);
  });
});
