/**
 * electron-builder hooks that VMP-sign the packaged app with castLabs EVS, so Widevine license servers (Netflix,
 * Disney+) accept it. Unsigned, the castLabs Electron still loads Widevine, but those services refuse to play.
 * macOS signs after pack and before codesign, so Apple's seal covers the VMP signature; Windows signs after
 * Authenticode, which would otherwise invalidate it. Needs `pip install castlabs-evs` and an account signed in with
 * `python -m castlabs_evs.account reauth`. Once the release workflow has signed in (OYA_VMP_REQUIRED) a failed signing
 * fails the build; otherwise, as locally, it warns and goes on.
 */
const { execFileSync } = require('node:child_process');
const { Arch } = require('electron-builder');

/** The Python with castlabs-evs: setup-python's `python` on Windows, where there is no `python3`. */
const PYTHON = process.platform === 'win32' ? 'python' : 'python3';

/** VMP-signs the app in `appOutDir`. `run` and `env` are seams for tests. */
function sign(appOutDir, run = execFileSync, env = process.env) {
  try {
    run(PYTHON, ['-m', 'castlabs_evs.vmp', 'sign-pkg', appOutDir], { stdio: 'inherit' });
  } catch (error) {
    if (env.OYA_VMP_REQUIRED) throw error;
    console.warn(`[widevine] VMP signing skipped (${error.message}): Netflix will refuse this build.`);
  }
}

/** afterPack: macOS only, and only the universal app; signing each arch's half would break the universal merge. */
function afterPack(context, run, env) {
  if (context.electronPlatformName !== 'darwin' || context.arch !== Arch.universal) return;
  sign(context.appOutDir, run, env);
}

/** afterSign: Windows only, once Authenticode has signed the executables. */
function afterSign(context, run, env) {
  if (context.electronPlatformName === 'win32') sign(context.appOutDir, run, env);
}

module.exports = afterPack;
module.exports.afterSign = afterSign;
module.exports.sign = sign;
