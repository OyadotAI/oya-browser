/** Independent projects can browse while an earlier search still holds one provider slot. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ownDataDir } from '../../support/data-dir.ts';
ownDataDir();
const { admittedCatalog } = await import('../../../../src/modules/assistants/catalog-admission.ts');
it('bounds a project across requests and releases its slot on failure', async () => {
  const started = Promise.withResolvers<void>(),
    hold = Promise.withResolvers<void>();
  const first = admittedCatalog('project-a', async () => {
    started.resolve();
    await hold.promise;
  });
  await started.promise;
  try {
    await assert.rejects(
      admittedCatalog('project-a', async () => true),
      /busy/,
    );
    assert.equal(await admittedCatalog('project-b', async () => true), true);
  } finally {
    hold.resolve();
    await first;
  }
  await assert.rejects(
    admittedCatalog('project-a', async () => {
      throw Error('offline');
    }),
    /offline/,
  );
  assert.equal(await admittedCatalog('project-a', async () => true), true);
});
