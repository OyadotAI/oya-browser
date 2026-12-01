/** An editor's concurrent samples cannot consume every slot needed by live contact handlers. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { authoring } from '../../../../../src/modules/assistants/program/capacity.ts';
import { sandbox } from '../../../../../src/modules/assistants/program/sandbox.ts';
it('limits competing previews per project and preserves live worker capacity', async () => {
  const held = Promise.withResolvers<void>();
  const sample = () => held.promise;
  const first = authoring('editor-a', sample),
    second = authoring('editor-b', sample);
  try {
    await assert.rejects(authoring('editor-a', sample), /busy/);
    await assert.rejects(authoring('editor-c', sample), /busy/);
    assert.deepEqual(await sandbox([{ code: 'return input;', input: 'live' }]), ['live']);
  } finally {
    held.resolve();
    await Promise.all([first, second]);
  }
  assert.equal(await authoring('editor-c', async () => true), true);
});
it('releases queued jobs when the enclosing turn deadline aborts', async () => {
  const { acquire, release } = await import('../../../../../src/modules/assistants/program/capacity.ts');
  const { PROGRAM_LIMIT } = await import('../../../../../src/modules/assistants/program/constants.ts');
  const controller = new AbortController();
  for (let i = 0; i < PROGRAM_LIMIT.workers; i++) await acquire();
  try {
    const queued = acquire(controller.signal);
    controller.abort();
    await assert.rejects(queued, { name: 'AbortError' });
  } finally {
    for (let i = 0; i < PROGRAM_LIMIT.workers; i++) release();
  }
  await acquire();
  release();
});
it('preserves foreground worker slots during a burst of background observers', async () => {
  const { observing } = await import('../../../../../src/modules/assistants/program/capacity.ts');
  const gate = Promise.withResolvers<void>();
  const jobs = Array.from({ length: 14 }, () => observing(undefined, () => gate.promise).catch(() => {}));
  try {
    assert.deepEqual(await sandbox([{ code: 'return input;', input: 'foreground' }]), ['foreground']);
  } finally {
    gate.resolve();
    await Promise.all(jobs);
  }
});
