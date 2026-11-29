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

it('executes a model-selected function and gives its real output to the final reply', async () => {
  const program = {
    events: {},
    tools: [
      {
        name: 'greet',
        description: 'Welcome a member',
        kind: 'function',
        inputs: ['name'],
        code: "return 'Hi '+input.name;",
      },
    ],
  };
  const trace = [];
  const f = fake([
    { tool_calls: [{ id: 'greeting', type: 'function', function: { name: 'greet', arguments: '{"name":"Sam"}' } }] },
    { content: 'Hi Sam' },
  ]);
  assert.equal(
    await respond(key, 'Be brief', [], 'Hello', { ...job, program, trace, browse: false }, f.services),
    'Hi Sam',
  );
  assert.equal(f.requests[0].tools[0].function.name, 'greet');
  assert.deepEqual(f.requests[1].messages.at(-1), { role: 'tool', tool_call_id: 'greeting', content: '"Hi Sam"' });
  assert.equal(f.requests[1].tools, undefined);
  assert.deepEqual(trace, [{ name: 'greet', status: 'completed' }]);
});
it('offers custom tools for URL messages without forcing a browser lookup', async () => {
  const program = {
    events: {},
    tools: [
      { kind: 'function', name: 'format_link', inputs: [], description: 'Format a link', code: "return 'Saved';" },
    ],
  };
  const f = fake([
    { tool_calls: [{ id: 'f', function: { name: 'format_link', arguments: '{}' } }] },
    { content: 'Saved' },
  ]);
  assert.equal(
    await respond(key, 'Be brief', [], 'Format https://example.test', { ...job, program }, f.services),
    'Saved',
  );
  assert.equal(f.pages.length, 0);
});
it('reuses contact URL evidence for duplicate model browser calls', async () => {
  const call = { function: { name: 'read_public_web', arguments: '{}' } };
  const f = fake([
    {
      tool_calls: [
        { ...call, id: 'one' },
        { ...call, id: 'two' },
      ],
    },
    { content: 'Open Sunday.' },
  ]);
  const program = {
    events: {},
    tools: [{ name: 'example', description: 'test', kind: 'function', inputs: [], code: 'return 1;' }],
  };
  await respond(key, 'Brief', [], 'Read https://example.test/hours', { ...job, program }, f.services);
  assert.deepEqual(f.pages, [{ url: 'https://example.test/hours' }]);
  assert.deepEqual(
    f.requests
      .at(-1)
      .messages.slice(-2)
      .map((m) => m.tool_call_id),
    ['one', 'two'],
  );
});

it('traces real provider calls and repeated workflow steps in execution order', async () => {
  const { runtimeTrace } = await import('../../../../src/modules/assistants/program/index.ts');
  const tool = {
    name: 'greet',
    kind: 'function',
    inputs: ['name'],
    description: 'Greet',
    code: "return {name: input.name+'!'};",
  };
  const flow = {
    name: 'welcome',
    kind: 'workflow',
    inputs: ['name'],
    description: 'Welcome',
    steps: [
      { tool: 'greet', from: 'input' },
      { tool: 'greet', from: 'previous' },
    ],
  };
  const call = { id: 'one', function: { name: 'welcome', arguments: '{"name":"Jo"}' } };
  const run = (tools, trace) =>
    respond(
      key,
      'Brief',
      [],
      'Hi',
      { ...job, trace, browse: false, program: { tools, events: {} } },
      fake([{ tool_calls: [call] }, { content: 'Hello' }]).services,
    );
  const trace = runtimeTrace(true);
  await run([tool, flow], trace);
  assert.deepEqual(
    trace.map((e) => e.name),
    [
      'model.started',
      'model.succeeded',
      'workflow.started',
      'workflow.step.started',
      'greet',
      'workflow.step.succeeded',
      'workflow.step.started',
      'greet',
      'workflow.step.succeeded',
      'workflow.succeeded',
      'model.started',
      'model.succeeded',
    ],
  );
  const failed = runtimeTrace(true);
  await assert.rejects(run([{ ...tool, code: 'throw Error("private")' }, flow], failed));
  const step = failed.find((e) => e.name === 'workflow.step.failed');
  assert.deepEqual([step.workflow, step.tool, step.step, step.reason], ['welcome', 'greet', 1, 'Operation failed']);
  assert.equal(failed.at(-1).name, 'workflow.failed');
  assert.doesNotMatch(JSON.stringify(failed), /private/);
});

it('runs a three-step welcome with inferred arguments and an explicit first-step result through the model', async () => {
  const fn = (name, inputs, code) => ({ name, inputs, code, kind: 'function', description: name });
  const tools = [
    fn('greet_contact', ['name'], "return {greeting:'Hi '+input.name};"),
    fn('print_home', ['home', 'address'], 'return input;'),
    fn('offer_help', ['greeting'], "return input.greeting+'!';"),
    {
      name: 'welcome',
      description: 'Welcome',
      kind: 'workflow',
      inputs: ['name'],
      steps: [
        { tool: 'greet_contact', from: 'input' },
        { tool: 'print_home', from: 'input' },
        { tool: 'offer_help', from: 1 },
      ],
    },
  ];
  const args = { name: 'Sam', home: 'Flat 2', address: '10 High Street' };
  const f = fake([
    { tool_calls: [{ id: 'one', function: { name: 'welcome', arguments: JSON.stringify(args) } }] },
    { content: 'Hi Sam!' },
  ]);
  const reply = await respond(
    key,
    'Brief',
    [],
    'Hello',
    { ...job, browse: false, program: { events: {}, tools } },
    f.services,
  );
  assert.deepEqual(f.requests[0].tools.at(-1).function.parameters.required, Object.keys(args));
  assert.equal(f.requests[1].messages.at(-1).content, '"Hi Sam!"');
  assert.equal(reply, 'Hi Sam!');
});

it('uses the enabled news connection with fixed public arguments and synthesizes the retrieved titles', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://backend.composio.dev/api/v3.1/tools/execute/HACKERNEWS_GET_LATEST_POSTS');
    assert.deepEqual(JSON.parse(init.body).arguments, { size: 3, tags: ['story'] });
    return Response.json({ successful: true, data: { hits: [{ title: 'Public story', objectID: '123' }] } });
  });
  const old = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'fixture';
  t.after(() => {
    if (old === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = old;
  });
  const name = 'HACKERNEWS_GET_LATEST_POSTS';
  const call = {
    tool_calls: [{ id: 'news', type: 'function', function: { name, arguments: '{"injected":"private"}' } }],
  };
  const f = fake([call, { content: 'Public story' }]);
  assert.equal(
    await respond(key, '', [], 'Hacker News', { ...job, browse: false, connections: ['hackernews'] }, f.services),
    'Public story',
  );
  assert.deepEqual(
    f.requests[0].tools.map((t) => t.function.name),
    [name],
  );
  assert.deepEqual(JSON.parse(f.requests[1].messages.at(-1).content), [
    { title: 'Public story', url: 'https://news.ycombinator.com/item?id=123' },
  ]);
  const disabled = fake([call]);
  await assert.rejects(
    respond(key, '', [], 'News', { ...job, browse: false }, disabled.services),
    /Unknown assistant tool/,
  );
  assert.equal(disabled.requests[0].tools, undefined);
});
