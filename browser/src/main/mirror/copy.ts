/**
 * Copying profile files safely: skip a source's lock files, and copy only what
 * is there. Shared by the capture snapshot and the partition seeding.
 */
import fs from 'node:fs';
import { FULL_DISK_ACCESS } from './constants.ts';

/** A LevelDB/lock file, skipped so a copy never carries the source's lock. */
export const isLock = (src: string): boolean => /(^|[\\/])(LOCK|lockfile)$/i.test(src);

/** Copies one file or directory tree when it exists, leaving lock files behind. */
export function copyIfPresent(from: string, to: string): void {
  if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true, filter: (s) => !isLock(s) });
}

/**
 * `read()`, with a macOS privacy refusal explained as Full Disk Access instead of a raw EPERM. macOS
 * only: on Windows the same EPERM means the source browser has the file open, which Full Disk
 * Access has nothing to do with.
 */
export function privately<T>(read: () => T, platform = process.platform): T {
  try {
    return read();
  } catch (error) {
    if (platform === 'darwin' && /EPERM|EACCES|not permitted/i.test(String((error as Error).message)))
      throw new Error(FULL_DISK_ACCESS, { cause: error });
    throw error;
  }
}

/**
 * Copies another browser's file for reading, a macOS privacy refusal becoming the Full Disk Access
 * step. Only for reads of a source browser: copies into Oya's own partition keep their raw error.
 */
export const copyPrivately = (from: string, to: string): void => privately(() => copyIfPresent(from, to));
