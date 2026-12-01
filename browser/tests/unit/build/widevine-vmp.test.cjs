/** The VMP-signing hooks sign the right app at the right moment, and fail a release only once it was asked to sign. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Arch } = require('electron-builder');
const afterPack = require('../../../build/widevine-vmp.cjs');
const afterSign = require('../../../build/widevine-vmp-win.cjs');

/** A runner that records each command it is given. */
function recorder() {
  const calls = [];
  const run = (file, args) => calls.push([file, ...args]);
  return { calls, run };
}

test('macOS signs the universal app after pack, and never one arch half of it', () => {
  const { calls, run } = recorder();
  afterPack({ electronPlatformName: 'darwin', arch: Arch.arm64, appOutDir: 'arm' }, run, {});
  afterPack({ electronPlatformName: 'darwin', arch: Arch.universal, appOutDir: 'uni' }, run, {});
  assert.deepEqual(calls.map((call) => call.slice(1)), [['-m', 'castlabs_evs.vmp', 'sign-pkg', 'uni']]);
});

test('Windows signs after Authenticode, never after pack', () => {
  const { calls, run } = recorder();
  afterPack({ electronPlatformName: 'win32', arch: Arch.x64, appOutDir: 'win' }, run, {});
  afterSign({ electronPlatformName: 'win32', arch: Arch.x64, appOutDir: 'win' }, run, {});
  afterSign({ electronPlatformName: 'darwin', arch: Arch.universal, appOutDir: 'mac' }, run, {});
  assert.deepEqual(calls.map((call) => call.at(-1)), ['win']);
});

test('a failed signing warns locally but fails a release that signed in to EVS', (t) => {
  const fail = () => {
    throw new Error('no evs');
  };
  t.mock.method(console, 'warn', () => {});
  assert.doesNotThrow(() => afterPack.sign('app', fail, {}));
  assert.throws(() => afterPack.sign('app', fail, { OYA_VMP_REQUIRED: '1' }), /no evs/);
});
