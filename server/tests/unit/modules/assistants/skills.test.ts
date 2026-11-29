/** Reusable skills are private to one project, with assignment and runtime effects independent per assistant. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ownDataDir } from '../../support/data-dir.ts';
ownDataDir();
const { control } = await import('../../../../src/modules/control/service.ts');
const { create, change } = await import('../../../../src/modules/assistants/records.ts');
const { createSkill } = await import('../../../../src/modules/assistants/skills.ts');
const { submit, threadKey } = await import('../../../../src/modules/assistants/inbox.ts');
const { processThread } = await import('../../../../src/modules/assistants/worker.ts');
it('rejects foreign skills and applies only attached skills and enabled plugins to the next turn', async () => {
  const project = (await control().project('owner')).id,
    other = (await control().project('other')).id;
  const skill = await createSkill(project, { name: 'Compare', instructions: 'Compare totals first.' });
  const input = { name: 'Muse', instructions: 'Be brief' };
  const a = await create(project, { ...input, skillIds: [skill.id], plugins: [] });
  const b = await create(project, { ...input, skillIds: [skill.id] });
  await assert.rejects(create(other, { ...input, skillIds: [skill.id] }));
  await assert.rejects(change(project, a.id, { ...input, plugins: ['anything'] }));
  assert.deepEqual((await change(project, a.id, input)).skillIds, [skill.id]);
  await change(project, b.id, { ...input, skillIds: [] });
  await submit(project, a.id, 'sdk', { contact: 'one', messageId: '1', text: 'Which is cheaper?' });
  await processThread(
    threadKey(project, a.id, 'sdk', 'one'),
    control(),
    async (_key, instructions, _history, _text, job) => {
      assert.match(instructions, /Compare totals first/);
      assert.equal(job.browse, false);
      return 'Option A.';
    },
  );
});
