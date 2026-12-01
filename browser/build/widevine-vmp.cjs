/**
 * electron-builder hooks that VMP-sign the packaged app with castLabs EVS, so Widevine license servers (Netflix,
 * Disney+) accept it. Unsigned, the castLabs Electron still loads Widevine, but those services refuse to play.
 * macOS signs after pack and before codesign, so Apple's seal covers the VMP signature; Windows signs after
 * Authenticode, which would otherwise invalidate it. Needs `pip install castlabs-evs` and an account signed in with
 * `python -m castlabs_evs.account reauth`. In CI, or once the release workflow has signed in (OYA_VMP_REQUIRED), a
 * failed signing fails the build, so a release never ships unsigned; locally it warns and goes on.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { Arch } = require('electron-builder');

/** The Python with castlabs-evs: setup-python's `python` on Windows, where there is no `python3`. */
const PYTHON = process.platform === 'win32' ? 'python' : 'python3';

/** VMP-signs the app in `appOutDir`. `run` and `env` are seams for tests. */
function sign(appOutDir, run = execFileSync, env = process.env) {
  try {
    run(PYTHON, ['-m', 'castlabs_evs.vmp', 'sign-pkg', appOutDir], { stdio: 'inherit' });
  } catch (error) {
    if (env.OYA_VMP_REQUIRED || env.CI) throw error;
    console.warn(`[widevine] VMP signing skipped (${error.message}): Netflix will refuse this build.`);
  }
}

/**
 * Removes the VMP signatures castLabs ships in one arch's app. Each arch's differs, and the universal merge refuses
 * any non-binary file that differs between the two (electron/universal), so they go before it; EVS then signs the
 * merged app once, which is the signature Widevine checks.
 */
function dropArchSignatures(appOutDir) {
  for (const file of fs.globSync('**/*.sig', { cwd: appOutDir })) fs.rmSync(path.join(appOutDir, file), { force: true });
}

/** afterPack, macOS only: each arch's app loses castLabs' signatures, and the universal app is signed once. */
function afterPack(context, run, env) {
  if (context.electronPlatformName !== 'darwin') return;
  if (context.arch === Arch.universal) sign(context.appOutDir, run, env);
  else dropArchSignatures(context.appOutDir);
}

/** afterSign: Windows only, once Authenticode has signed the executables. */
function afterSign(context, run, env) {
  if (context.electronPlatformName === 'win32') sign(context.appOutDir, run, env);
}

module.exports = afterPack;
module.exports.afterSign = afterSign;
module.exports.sign = sign;
