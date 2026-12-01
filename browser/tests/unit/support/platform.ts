/** Runs one test as if on another operating system, restoring the real one afterwards. */
import type { TestContext } from 'node:test';

/** Makes `process.platform` read `platform` until the test ends. */
export function asPlatform(t: TestContext, platform: NodeJS.Platform): void {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: platform });
  t.after(() => Object.defineProperty(process, 'platform', real));
}
