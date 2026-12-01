/** Exercise isolated execution, revision checks, and persisted turn behavior with a local control store. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ownDataDir } from '../../../support/data-dir.ts';
ownDataDir();
const { control } = await import('../../../../../src/modules/control/service.ts');
const { create, change } = await import('../../../../../src/modules/assistants/records.ts');
const { saveProgram, readProgram, previewProgram } =
  await import('../../../../../src/modules/assistants/program/index.ts');
const { submit, threadKey, message } = await import('../../../../../src/modules/assistants/inbox.ts');
const { processThread } = await import('../../../../../src/modules/assistants/worker.ts');
const project = (await control().project('program-fixture')).id;
const base = { name: 'Test', instructions: 'Be brief' };
const fn = {
  kind: 'function',
  name: 'hello',
  description: 'Greet',
  inputs: ['name'],
  code: "return {name: input.name + '!'};",
};
const welcome = {
  kind: 'workflow',
  name: 'welcome',
  description: 'Welcome',
  inputs: ['name'],
  steps: [
    { tool: 'hello', from: 'input' },
    { tool: 'hello', from: 'previous' },
  ],
};
const program = {
  events: {
    'message.received': 'return {reply: input.text.toUpperCase()};',
    'reply.prepared': "return input.reply + '!';",
  },
  tools: [fn, welcome],
};
it('executes saved event handlers once on an ordinary contact message and keeps code off the overview', async () => {
  const { id } = await create(project, base);
  assert.equal((await saveProgram(project, id, { program, revision: 0 })).revision, 1);
  await assert.rejects(saveProgram(project, id, { program, revision: 0 }), /Reload/);
  assert.equal('program' in (await change(project, id, base)), false);
  const body = { contact: 'c', messageId: 'm', text: 'hi' };
  const result = await submit(project, id, 'test', body);
  const thread = threadKey(project, id, 'test', 'c');
  await processThread(thread, control(), async () => assert.fail('Direct replies skip the model'));
  const receipt = await message(project, id, result.id);
  assert.equal(receipt.reply, 'HI!');
  assert.deepEqual(
    receipt.trace.map((t) => t.name),
    ['contact.first_seen', 'turn.started', ...Object.keys(program.events), 'turn.completed'],
  );
  assert.equal((await submit(project, id, 'test', body)).id, result.id);
  assert.equal(await processThread(thread), false);
  await assert.rejects(readProgram('another-project', id), /not found/);
});
it('previews ordered outputs and marks steps skipped after a failing function', async () => {
  const { id } = await create(project, base);
  const test = (tools) =>
    previewProgram(project, id, {
      program: { events: {}, tools },
      kind: 'tool',
      name: 'welcome',
      input: { name: 'Jo' },
    });
  assert.deepEqual((await test([fn, welcome])).output, { name: 'Jo!!' });
  const failure = await test([{ ...fn, code: 'throw Error("private details");' }, welcome]);
  assert.deepEqual(
    failure.trace.map((s) => s.status),
    ['failed', 'skipped'],
  );
  assert.doesNotMatch(JSON.stringify(failure), /private details/);
  assert.equal((await readProgram(project, id)).revision, 0);
});
it('bounds execution and exposes no host capabilities in the function realm', async () => {
  const { id } = await create(project, base);
  const run = (code) =>
    previewProgram(project, id, {
      program: { events: {}, tools: [{ ...fn, code }] },
      kind: 'tool',
      name: 'hello',
      input: { name: 'Jo' },
    });
  assert.deepEqual(
    (await run('return [typeof process, typeof require, typeof fetch];')).output,
    Array(3).fill('undefined'),
  );
  assert.equal((await run('for (;;) {}')).ok, false);
  assert.equal((await run("return 'x'.repeat(10000);")).ok, false);
  await assert.rejects(
    saveProgram(project, id, { program: { events: {}, tools: [{ ...fn, code: '{' }] }, revision: 0 }),
  );
  assert.equal((await readProgram(project, id)).revision, 0);
});

it('captures console output in a draft test even when its return contract fails', async () => {
  const { id } = await create(project, base);
  const preview = (code) =>
    previewProgram(project, id, {
      kind: 'event',
      name: 'message.received',
      input: { text: 'hi' },
      program: { events: { 'message.received': code }, tools: [] },
    });
  const ok = await preview('console.log("hi"); return {context: input.text};');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.trace[0].logs, ['hi']);
  const failed = await preview('console.log("hi");');
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.trace[0].logs, ['hi']);
  assert.match(failed.error, /Return.*context/);
});
it('runs observers without requiring a return or changing the outcome on error', async () => {
  const { id } = await create(project, base);
  const events = {
    ...program.events,
    'turn.started': 'throw Error("guest detail")',
    'turn.completed': 'console.log(input);',
  };
  await saveProgram(project, id, { revision: 0, program: { events, tools: [] } });
  for (const messageId of ['first', 'next']) {
    const { id: messageIdSaved } = await submit(project, id, 'test', { contact: 'observer', messageId, text: 'hello' });
    await processThread(threadKey(project, id, 'test', 'observer'));
    const r = await message(project, id, messageIdSaved);
    assert.equal(r.reply, 'HELLO!');
    assert.equal(r.trace.find((e) => e.name === 'turn.started').status, 'handler failed');
    assert.equal(r.trace.at(-1).status, 'completed');
    assert.equal(
      r.trace.some((e) => e.name === 'contact.first_seen'),
      messageId === 'first',
    );
    assert.doesNotMatch(JSON.stringify(r.trace), /guest detail|HELLO|logs/);
  }
});
it('previews every documented event using the runtime contract and publishes the same OpenAPI names', async () => {
  const { eventCatalog } = await import('../../../../../src/modules/assistants/program/index.ts');
  const { default: spec } = await import('../../../../../src/public/openapi.json', { with: { type: 'json' } });
  const { id } = await create(project, base);
  assert.deepEqual(
    Object.keys(spec.components.schemas.AssistantProgram.properties.events.properties).sort(),
    eventCatalog.map((e) => e.name).sort(),
  );
  for (const e of eventCatalog) {
    const result = await previewProgram(project, id, {
      kind: 'event',
      name: e.name,
      input: e.sample,
      program: { events: { [e.name]: e.code }, tools: [] },
    });
    assert.equal(result.ok, true, e.name);
  }
});
it('retains sample logs from nested observers and a throwing tool without exposing its exception', async () => {
  const { id } = await create(project, base);
  const sample = {
    events: { 'tool.started': 'console.log(42);' },
    tools: [{ ...fn, code: 'console.log(123); throw Error("private");' }],
  };
  const r = await previewProgram(project, id, { kind: 'tool', name: fn.name, program: sample, input: { name: 'Sam' } });
  assert.equal(r.ok, false);
  assert.deepEqual(
    r.trace.flatMap((e) => e.logs || []),
    ['42', '123'],
  );
  assert.doesNotMatch(JSON.stringify(r), /private/);
});

it('runs only the terminal observer when recovering an expired ordinary turn', async () => {
  const { id } = await create(project, base);
  const events = { 'turn.failed': 'throw Error("observer");' };
  await saveProgram(project, id, { revision: 0, program: { events, tools: [] } });
  const turn = await submit(project, id, 'test', { contact: 'recovery', messageId: 'old', text: 'Hi' });
  const key = threadKey(project, id, 'test', 'recovery');
  await control().store.transact(async (tx) => {
    const thread = await tx.get('assistant_thread', key);
    tx.put('assistant_thread', key, { ...thread, state: 'running', until: 0, token: 'expired' });
  });
  await processThread(key, control(), async () => assert.fail('Recovery must not reissue a model call'));
  const result = await message(project, id, turn.id);
  assert.equal(result.state, 'failed');
  assert.deepEqual(result.trace, [{ name: 'turn.failed', status: 'handler failed' }]);
  assert.equal(result.tracePending, undefined);
});
it('tests the selected welcome workflow while an unrelated tool draft is unfinished', async () => {
  const { id } = await create(project, base);
  const draft = { events: {}, tools: [{ ...fn, name: '' }, fn, welcome] };
  const r = await previewProgram(project, id, {
    program: draft,
    kind: 'tool',
    name: 'welcome',
    input: { name: 'Sam' },
  });
  assert.deepEqual(r.output, { name: 'Sam!!' });
  await assert.rejects(saveProgram(project, id, { program: draft, revision: 0 }), /Tool 1 name/);
});
it('reports an unavailable handler outcome when post-commit tracking is interrupted', async () => {
  const { receipt } = await import('../../../../../src/modules/assistants/inbox.ts');
  const { pack } = await import('../../../../../src/modules/assistants/records.ts');
  const base = {
    id: 'expired-trace',
    project,
    channel: 'test',
    state: 'completed',
    trace: [{ name: 'turn.completed', status: 'handler pending' }],
  };
  const turn = { ...base, value: pack('turn', base, { text: 'hi', reply: 'hello' }) };
  const pending = receipt({ ...turn, traceUntil: Date.now() + 10000 });
  assert.equal(pending.tracePending, true);
  const expired = receipt({ ...turn, traceUntil: 1 });
  assert.equal(expired.reply, 'hello');
  assert.equal(expired.tracePending, undefined);
  assert.equal(expired.trace[0].status, 'handler outcome unavailable');
});

it('shows sample I/O for a specific earlier result and identifies the failing step and producer', async () => {
  const { id } = await create(project, base);
  const greeting = { ...fn, name: 'greet_contact', code: "return {greeting:'Hi '+input.name};" };
  const home = { ...fn, name: 'print_home', inputs: ['home', 'address'], code: 'return input;' };
  const offer = { ...fn, name: 'offer_help', inputs: ['greeting'], code: 'return input.greeting;' };
  const sample = { name: 'Sam', home: 'Flat 2', address: '10 High Street' };
  const draft = (from) => ({
    events: {},
    tools: [
      greeting,
      home,
      offer,
      {
        ...welcome,
        steps: [
          { tool: greeting.name, from: 'input' },
          { tool: home.name, from: 'input' },
          { tool: offer.name, from },
        ],
      },
    ],
  });
  const run = (from, input) =>
    previewProgram(project, id, { program: draft(from), kind: 'tool', name: 'welcome', input });
  const good = await run(1, sample);
  assert.equal(good.output, 'Hi Sam');
  assert.deepEqual(
    good.trace.map((s) => s.input),
    [sample, sample, { greeting: 'Hi Sam' }],
  );
  const missing = await run(1, { name: 'Sam' });
  assert.match(missing.error, /Step 2 · print_home needs home, address from Workflow input/);
  const wrong = await run('previous', sample);
  assert.match(wrong.error, /Step 3 · offer_help needs greeting from step 2 · print_home/);
  for (const source of [0, 3, 1.5, '1']) await assert.rejects(run(source, sample), /earlier step/);
});
it('retains bounded input on guest failure and ignores unrelated unfinished workflow observers', async () => {
  const { id } = await create(project, base);
  const input = { name: 'sample' };
  const r = await previewProgram(project, id, {
    kind: 'tool',
    name: 'hello',
    input,
    program: { events: { 'workflow.started': '' }, tools: [{ ...fn, code: 'throw Error();' }] },
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.trace[0].input, input);
});
it('keeps larger inferred unions usable for existing workflows with individually bounded declarations', async () => {
  const { id } = await create(project, base);
  const a = { ...fn, inputs: ['a', 'b', 'c', 'd', 'e'], code: 'return input.a;' };
  const b = { ...fn, name: 'other', inputs: ['f', 'g', 'h', 'i'], code: 'return input.i;' };
  const flow = {
    ...welcome,
    inputs: [],
    steps: [
      { tool: a.name, from: 'input' },
      { tool: b.name, from: 'input' },
    ],
  };
  const program = { tools: [a, b, flow], events: {} };
  const input = Object.fromEntries([...a.inputs, ...b.inputs].map((k) => [k, k]));
  await saveProgram(project, id, { program, revision: 0 });
  assert.equal((await previewProgram(project, id, { program, kind: 'tool', name: flow.name, input })).output, 'i');
});

it('saves bounded function data and isolates it from arguments, other functions and later calls', async () => {
  const { id } = await create(project, base);
  const data = { cities: ['Bath'], filler: 'a'.repeat(85_000) };
  const tool = { ...fn, data, code: 'return {name: data.cities.pop() + input.name};' };
  const other = { ...fn, name: 'old', code: 'const data = input; return data;' };
  const testProgram = { events: {}, tools: [tool, other, welcome] };
  const saved = await saveProgram(project, id, { revision: 0, program: testProgram });
  assert.deepEqual(saved.program.tools[0].data, data);
  const run = (name) =>
    previewProgram(project, id, { program: testProgram, kind: 'tool', name, input: { name: ' Spa', data: {} } });
  assert.deepEqual((await run('hello')).output, { name: 'Bath Spa' });
  assert.deepEqual((await run('welcome')).output, { name: 'BathBath Spa' });
  assert.deepEqual((await run('old')).output, { name: ' Spa', data: {} });
  const tooLarge = { ...tool, data: 'é'.repeat(70_000) };
  await assert.rejects(
    saveProgram(project, id, { revision: 1, program: { events: {}, tools: [tooLarge] } }),
    /data exceeds/,
  );
  assert.equal((await readProgram(project, id)).revision, 1);
});

it('gives a function its full time after its attached data is loaded, and still stops one that overruns', async () => {
  const { id } = await create(project, base);
  const data = { rows: Array.from({ length: 5_000 }, (_, i) => ['Venue ' + i, 'BA1']) };
  const busy = (ms) => `const t = Date.now(); while (Date.now() - t < ${ms}) {} return data.rows.length;`;
  const run = (ms) => {
    const program = { events: {}, tools: [{ ...fn, data, code: busy(ms) }] };
    return previewProgram(project, id, { program, kind: 'tool', name: fn.name, input: { name: 'x' } });
  };
  assert.equal((await run(80)).output, 5_000);
  const over = await run(400);
  assert.equal(over.ok, false);
  assert.match(over.error, /execution limit/);
});
