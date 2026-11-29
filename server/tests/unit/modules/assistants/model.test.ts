/** Exercise one-bubble responses, fresh Oya evidence, and the persisted model selection. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ownDataDir } from '../../support/data-dir.ts';
ownDataDir();
const { set } = await import('../../../../src/modules/config/service.ts');
const { respond } = await import('../../../../src/modules/assistants/model.ts');
const { validatePin } = await import('../../../../src/modules/assistants/choices.ts');
const { destination } = await import('../../../../src/modules/assistants/browser.ts');
const { create, changeModel, change, list } = await import('../../../../src/modules/assistants/records.ts');
const { control } = await import('../../../../src/modules/control/service.ts');
const key = 'assistant-model-fixture';
await set(key, { llm_provider: 'gemini', openai_api_key: 'fixture', chat_model: 'gemini-3.8-flash' });
const pin = { provider: 'gemini', model: 'gemini-3.7-flash' };
const job = { turn: { id: 'test' }, pin };
function fake(answers) {
  const calls = [],
    charges = [],
    pages = [],
    requests = [];
  const llm = {
    model: 'gemini-3.8-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    freshKey: async () => 'fixture',
  };
  const services = {
    admitModel: async () => ({ llm }),
    chatCompletion: async (r) => {
      calls.push(r.model);
      requests.push(r);
      return { choices: [{ message: answers.shift() }] };
    },
    billUsage: (ctx) => charges.push(ctx.llm.model),
    lookup: async (_key, _turn, input) => {
      pages.push(input);
      return { url: 'https://example.test/hours', text: 'Sunday: 9am' };
    },
  };
  return { services, calls, charges, pages, requests };
}
it('answers a greeting directly with the pinned model and no lookup', async () => {
  const f = fake([{ content: 'Hey!' }]);
  assert.equal(await respond(key, 'Be brief', [], 'Hi', job, f.services), 'Hey!');
  assert.deepEqual(f.calls, [pin.model]);
  assert.deepEqual(f.charges, f.calls);
  assert.deepEqual(f.pages, []);
});
it('uses the same pinned model for lookup and reading and includes the observed source', async () => {
  const f = fake([{ content: 'They open at 9am.' }]);
  assert.match(
    await respond(key, 'Be brief', [], 'Read https://example.test/hours', job, f.services),
    /https:\/\/example\.test\/hours/,
  );
  assert.deepEqual(f.calls, [pin.model]);
  assert.deepEqual(f.calls, f.charges);
  assert.equal(f.pages.length, 1);
});
it('preserves a pin on a legacy instruction update and permits explicit inheritance', async () => {
  const scope = (await control().project(key)).id;
  const input = { name: 'Muse', instructions: 'Text naturally' };
  const row = await create(scope, input);
  assert.throws(() => validatePin(key, { provider: 'other', model: pin.model }), /unavailable/);
  await changeModel(scope, row.id, validatePin(key, pin));
  assert.deepEqual((await change(scope, row.id, input)).model, pin);
  await changeModel(scope, row.id, null);
  assert.equal((await list(scope))[0].model, null);
});
it('rejects private destinations and embedded credentials before allocating a browser', async () => {
  await assert.rejects(destination({ url: 'http://127.0.0.1/' }));
  await assert.rejects(destination({ url: 'https://user:pass@example.test/' }));
});

it('keeps builder and contact memory out of public queries and restricts source selection to observed links', async () => {
  const call = { function: { name: 'read_public_web', arguments: '{"url":"https://untrusted.test/memory-secret"}' } };
  const f = fake([
    { tool_calls: [call] },
    { content: 'public opening hours' },
    { content: '0' },
    { content: 'Open at nine.' },
  ]);
  const url = 'https://observed.test/hours';
  f.services.lookup = async (_key, _turn, input) => {
    f.pages.push(input);
    return { url, text: 'Open at nine', links: [{ url, title: 'Hours' }] };
  };
  await respond(
    key,
    'builder-secret',
    [{ role: 'user', content: 'memory-secret' }],
    'Check the public opening hours.',
    job,
    f.services,
  );
  assert.deepEqual(f.pages, [{ query: 'public opening hours' }, { url }]);
  assert.doesNotMatch(JSON.stringify(f.requests.slice(1, 3)), /memory-secret|builder-secret/);
  assert.equal(f.requests.at(-1).tools, undefined);
  assert.deepEqual(f.calls, Array(4).fill(pin.model));
});
it('refuses to dispatch a saved pin through a changed provider endpoint', async () => {
  const f = fake([]);
  f.services.admitModel = async () => ({
    llm: { model: pin.model, baseUrl: 'https://other.test/', freshKey: async () => 'fixture' },
  });
  await assert.rejects(respond(key, 'Be brief', [], 'Hi', job, f.services), /provider changed/);
  assert.deepEqual(f.calls, []);
});
it('does not offer a web tool or open direct URLs when public browsing is off', async () => {
  const f = fake([{ content: 'I can’t open the page.' }]);
  await respond(key, 'Please browse.', [], 'Read https://example.test/hours', { ...job, browse: false }, f.services);
  assert.deepEqual(f.pages, []);
  assert.equal(f.requests[0].tools, undefined);
});
