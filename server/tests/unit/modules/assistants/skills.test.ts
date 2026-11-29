/** Reusable skills are private to one project, with assignment and runtime effects independent per assistant. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ownDataDir } from '../../support/data-dir.ts';
ownDataDir();
const { control } = await import('../../../../src/modules/control/service.ts');
const { create, change, list } = await import('../../../../src/modules/assistants/records.ts');
const { createSkill, deleteSkill, listSkills, claimSkills } =
  await import('../../../../src/modules/assistants/skills.ts');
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

const { readProgram, saveProgram } = await import('../../../../src/modules/assistants/program/index.ts');
it('deletes a shared skill and all assignments while preserving other skills, snapshots and program revision', async () => {
  const service = control(),
    p = (await service.project('one')).id,
    other = (await service.project('two')).id;
  const skill = await createSkill(p, { name: 'Shared', instructions: 'Old instructions' });
  const keep = await createSkill(p, { name: 'Other', instructions: 'Keep' });
  const data = { name: 'A', instructions: 'Test', skillIds: [skill.id, keep.id] };
  const a = await create(p, data);
  await create(p, { ...data, name: 'B' });
  const saved = await saveProgram(p, a.id, {
    revision: 0,
    program: { tools: [], events: { 'message.received': 'return {context: input.text};' } },
  });
  const inFlight = await service.store.transact(async (tx) => claimSkills(tx, await tx.get('assistant', a.id)));
  await assert.rejects(deleteSkill(other, skill.id), /not found/);
  await deleteSkill(p, skill.id);
  assert.deepEqual(
    inFlight.map((s) => s.id),
    [skill.id, keep.id],
  );
  assert.deepEqual(
    (await list(p)).map((a) => a.skillIds),
    [[keep.id], [keep.id]],
  );
  assert.deepEqual(
    (await listSkills(p)).map((s) => s.id),
    [keep.id],
  );
  assert.deepEqual(await readProgram(p, a.id), saved);
  await assert.rejects(change(p, a.id, data), /not found/);
  await assert.rejects(deleteSkill(p, skill.id), /not found/);
});
it('cannot restore a deleted ID through a concurrent assignment', async () => {
  const p = (await control().project('race')).id;
  const skill = await createSkill(p, { name: 'Race', instructions: 'Testing' });
  const def = { name: 'Bot', instructions: 'Answer' };
  const a = await create(p, def);
  const [deletion] = await Promise.allSettled([
    deleteSkill(p, skill.id),
    change(p, a.id, { ...def, skillIds: [skill.id] }),
  ]);
  assert.equal(deletion.status, 'fulfilled');
  assert.deepEqual((await list(p))[0].skillIds, []);
});

it('retries a paused nonserial claim after another transaction removes the skill', async () => {
  const store = control().store,
    p = (await control().project('paused-claim')).id;
  const skill = await createSkill(p, { name: 'Paused', instructions: 'Must disappear' });
  const agent = await create(p, { name: 'Work', instructions: 'Test', skillIds: [skill.id] });
  const paused = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const wasSerial = store.serial;
  store.serial = false;
  try {
    let runs = 0;
    const claiming = store.transact(async (tx) => {
      const result = await claimSkills(tx, await tx.get('assistant', agent.id));
      if (++runs === 1) {
        paused.resolve();
        await resume.promise;
      }
      return result;
    });
    await paused.promise;
    try {
      await deleteSkill(p, skill.id);
    } finally {
      resume.resolve();
    }
    assert.deepEqual(await claiming, []);
    assert.equal(runs, 2);
  } finally {
    store.serial = wasSerial;
  }
});
