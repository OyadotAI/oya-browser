/** Unit tests for src/main/mirror/copy.ts: copying another browser's files, a macOS privacy refusal explained. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { privately, copyPrivately } from '../../../../src/main/mirror/copy.ts';
import { FULL_DISK_ACCESS } from '../../../../src/main/mirror/constants.ts';
import { asPlatform } from '../../support/platform.ts';

it('turns a macOS privacy refusal into the Full Disk Access step, and leaves other errors alone', () => {
  const refused = Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' });
  assert.throws(
    () =>
      privately(() => {
        throw refused;
      }, 'darwin'),
    { message: FULL_DISK_ACCESS },
  );
  assert.throws(
    () =>
      privately(() => {
        throw new Error('disk on fire');
      }, 'darwin'),
    /disk on fire/,
  );
});

it('leaves a Windows EPERM as it is: there it means the browser has the file open, not macOS privacy', () => {
  const locked = new Error('EPERM: operation not permitted, copyfile');
  assert.throws(
    () =>
      privately(() => {
        throw locked;
      }, 'win32'),
    /EPERM/,
  );
});
it('copies a readable file, and turns an EPERM copy into the Full Disk Access step on macOS', (t) => {
  asPlatform(t, 'darwin');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oya-copy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'Cookies'), 'rows');
  copyPrivately(path.join(root, 'Cookies'), path.join(root, 'copy'));
  assert.equal(fs.readFileSync(path.join(root, 'copy'), 'utf8'), 'rows');
  t.mock.method(fs, 'cpSync', () => {
    throw Object.assign(new Error('EPERM: operation not permitted, copyfile'), { code: 'EPERM' });
  });
  assert.throws(() => copyPrivately(path.join(root, 'Cookies'), path.join(root, 'again')), {
    message: FULL_DISK_ACCESS,
  });
});
