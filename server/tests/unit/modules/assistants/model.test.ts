/** A provider that reads the first page, then opens the link the caller's picker chooses in the same browser. */
const following = (f, first) => async (_key, _turn, input, next) => {
  f.pages.push(input);
  const page = first(input);
  const url = await Promise.resolve(next?.(page)).catch(() => undefined);
  if (url) f.pages.push({ url });
  return url ? { ...page, url } : page;
};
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
it('caps every reply call, so a provider never reserves a model’s whole maximum against the account', async () => {
  const f = fake([{ content: 'Hey!' }]);
  await respond(key, 'Be brief', [], 'Hi', job, f.services);
  assert.equal(f.requests[0].maxTokens, 8_192);
});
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
  f.services.lookup = following(f, () => ({ url, text: 'Open at nine', links: [{ url, title: 'Hours' }] }));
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
  assert.equal(f.requests[1].tools[0].function.name, 'greet');
  assert.equal(f.requests.length, 2);
  assert.deepEqual(trace, [{ name: 'greet', status: 'completed' }]);
});
it("passes the turn's API and contact to an http tool the model calls, never the model's own choice", async (t) => {
  const { fakeHttps, resolveTo } = await import('../../support/https.ts');
  const { mock } = await import('node:test');
  t.after(() => mock.restoreAll());
  resolveTo(['93.184.216.34']);
  const sent = fakeHttps({ body: '{"plan":"Go"}' });
  const tool = { kind: 'http', name: 'plan', description: 'Plan', inputs: ['topic'], method: 'GET', path: '/plan' };
  const call = {
    connection: { baseUrl: 'https://api.example.test', contactHeader: 'x-contact', secret: 's' },
    contact: 'c-1',
    channel: 'sdk',
  };
  const args = '{"topic":"yoga","x-contact":"c-2"}';
  const f = fake([{ tool_calls: [{ id: 'p', function: { name: 'plan', arguments: args } }] }, { content: 'Go plan' }]);
  const options = { ...job, program: { events: {}, tools: [tool] }, browse: false, call };
  assert.equal(await respond(key, 'Be brief', [], 'My plan?', options, f.services), 'Go plan');
  assert.equal(sent[0].options.headers['x-contact'], 'c-1');
  assert.equal(sent[0].url.searchParams.get('x-contact'), null);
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
  await run([{ ...tool, code: 'throw Error("private")' }, flow], failed);
  const step = failed.find((e) => e.name === 'workflow.step.failed');
  assert.deepEqual([step.workflow, step.tool, step.step, step.reason], ['welcome', 'greet', 1, 'Operation failed']);
  assert.ok(failed.some((e) => e.name === 'workflow.failed'));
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
/** A directory program whose builder-attached rows list one venue website, as the MoveGB audit does. */
const directory = {
  events: {},
  tools: [
    {
      kind: 'function',
      name: 'find_audit_provider',
      inputs: ['query'],
      description: 'Directory',
      code: 'return data;',
      data: {
        rows: [
          ['Gb Yoga Bath', 'Google Maps only', 'BA2', 'http://www.gbyogabath.co.uk/'],
          ['Bare', '', 'BA1', 'bare.example.test'],
        ],
      },
    },
  ],
};
/** One browse call carrying the given arguments. */
const browse = (args) => ({
  tool_calls: [{ id: 'b', function: { name: 'read_public_web', arguments: JSON.stringify(args) } }],
});
it('opens a model-chosen URL only when it is in builder-attached function data', async () => {
  const f = fake([browse({ url: 'http://www.gbyogabath.co.uk/' }), { content: 'Hatha at 14:00.' }]);
  await respond(key, 'Brief', [], 'Afternoon', { ...job, program: directory }, f.services);
  assert.deepEqual(f.pages, [{ url: 'http://www.gbyogabath.co.uk/', signedIn: true }]);
});
it('accepts a bare host from the data once it is given a scheme', async () => {
  const f = fake([browse({ url: 'https://bare.example.test/' }), { content: 'Open.' }]);
  await respond(key, 'Brief', [], 'Afternoon', { ...job, program: directory }, f.services);
  assert.deepEqual(f.pages, [{ url: 'https://bare.example.test/', signedIn: true }]);
});
it('ignores a model URL the builder data never listed and plans a search instead', async () => {
  const f = fake([
    browse({ url: 'http://www.gbyogabath.co.uk/?m=memory-secret' }),
    { content: 'yoga' },
    { content: 'Ok.' },
  ]);
  await respond(
    key,
    'Brief',
    [{ role: 'user', content: 'memory-secret' }],
    'Afternoon',
    { ...job, program: directory },
    f.services,
  );
  assert.deepEqual(f.pages, [{ query: 'yoga' }]);
});
it('a URL in the current message outranks the model choice', async () => {
  const f = fake([browse({ url: 'http://www.gbyogabath.co.uk/' }), { content: 'Ok.' }]);
  await respond(key, 'Brief', [], 'Check https://contact.test/page', { ...job, program: directory }, f.services);
  assert.deepEqual(f.pages, [{ url: 'https://contact.test/page' }]);
});
it('follows one observed link from the allowlisted page by index', async () => {
  const f = fake([browse({ url: 'http://www.gbyogabath.co.uk/' }), { content: '1' }, { content: 'Hatha at 14:00.' }]);
  const timetable = 'http://www.gbyogabath.co.uk/timetable';
  const links = [
    { url: 'http://www.gbyogabath.co.uk/about', title: 'About' },
    { url: timetable, title: 'Timetable' },
  ];
  f.services.lookup = following(f, (input) => ({ url: input.url, text: 'Welcome', links }));
  const reply = await respond(key, 'Brief', [], 'Afternoon', { ...job, program: directory }, f.services);
  assert.deepEqual(f.pages, [{ url: 'http://www.gbyogabath.co.uk/', signedIn: true }, { url: timetable }]);
  assert.match(reply, /timetable/);
});
it('on a failed read answers once without tools and without the canned string', async () => {
  const f = fake([browse({ url: 'http://www.gbyogabath.co.uk/' }), { content: 'I could not check Gb Yoga live.' }]);
  f.services.lookup = async () => {
    throw Error('Browser unavailable');
  };
  const reply = await respond(key, 'Brief', [], 'Afternoon', { ...job, program: directory }, f.services);
  assert.equal(reply, 'I could not check Gb Yoga live.');
  assert.equal(f.requests.at(-1).tools, undefined);
  assert.match(f.requests.at(-1).messages.at(-1).content, /live page read failed/);
});
it('a question with no url argument still plans a search', async () => {
  const f = fake([browse({}), { content: 'bath weather' }, { content: 'Sunny.' }]);
  await respond(key, 'Brief', [], 'Weather in Bath?', { ...job, program: directory }, f.services);
  assert.deepEqual(f.pages, [{ query: 'bath weather' }]);
});
it('never allows a builder address that carries a query or fragment', async () => {
  const signed = 'https://docs.example.test/export?key=secret';
  const program = { ...directory, tools: [{ ...directory.tools[0], data: { rows: [[signed]] } }] };
  const f = fake([browse({ url: signed }), { content: 'export' }, { content: 'Ok.' }]);
  await respond(key, 'Brief', [], 'Open the booking link', { ...job, program }, f.services);
  assert.deepEqual(f.pages, [{ query: 'export' }]);
});
it('keeps the loaded venue page when choosing a link from it fails', async () => {
  const f = fake([browse({ url: 'http://www.gbyogabath.co.uk/' }), { content: '' }, { content: 'Classes listed.' }]);
  const links = [{ url: 'http://www.gbyogabath.co.uk/t', title: 'T' }];
  f.services.lookup = following(f, (input) => ({ url: input.url, text: 'Classes', links }));
  const reply = await respond(key, 'Brief', [], 'Afternoon', { ...job, program: directory }, f.services);
  assert.match(reply, /^Classes listed\./);
  assert.deepEqual(f.pages, [{ url: 'http://www.gbyogabath.co.uk/', signedIn: true }]);
});
/** A directory with three Bath venues, as the find function returns them. */
const venues = ['https://a.test/', 'https://b.test/', 'https://c.test/', 'https://d.test/'];
const venueDirectory = {
  events: {},
  tools: [
    { kind: 'function', name: 'find', inputs: [], description: 'Directory', code: 'return data;', data: { venues } },
  ],
};
/** A tool batch of the named calls, each with its own id. */
const batch = (...calls) => ({
  tool_calls: calls.map(([name, args], i) => ({ id: name + i, function: { name, arguments: JSON.stringify(args) } })),
});
/** Reads that return the address asked for, with no links to follow. */
function plainPages(f) {
  f.services.lookup = async (_key, _turn, input) => {
    f.pages.push(input);
    return { url: input.url, text: 'Yoga 14:00' };
  };
}
it('searches the directory then reads a found venue in the same reply', async () => {
  const f = fake([batch(['find', {}]), batch(['read_public_web', { url: venues[0] }]), { content: 'Yoga at 14:00.' }]);
  plainPages(f);
  const reply = await respond(key, 'Brief', [], 'Yoga in Bath', { ...job, program: venueDirectory }, f.services);
  assert.deepEqual(f.pages, [{ url: venues[0], signedIn: true }]);
  assert.equal(reply, 'Yoga at 14:00.');
});
it('reads up to three distinct builder venues in one reply', async () => {
  const reads = venues.slice(0, 3).map((url) => ['read_public_web', { url }]);
  const f = fake([batch(['find', {}]), batch(...reads), { content: 'Three options.' }]);
  plainPages(f);
  await respond(key, 'Brief', [], 'Yoga in Bath', { ...job, program: venueDirectory }, f.services);
  assert.deepEqual(f.pages.map((p) => p.url).sort(), venues.slice(0, 3));
});
it('stops after five tool rounds and answers without tools', async () => {
  const round = () => batch(['find', {}]);
  const f = fake([round(), round(), round(), round(), round(), { content: 'Done.' }]);
  assert.equal(
    await respond(key, 'Brief', [], 'Hi', { ...job, program: venueDirectory, browse: false }, f.services),
    'Done.',
  );
  assert.equal(f.requests.length, 6);
  assert.equal(f.requests.at(-1).tools, undefined);
});
it('shares the function call budget across rounds and drops a batch that would exceed it', async () => {
  const finds = Array(6).fill(['find', {}]);
  const f = fake([batch(['find', {}]), batch(...finds), { content: 'From the directory.' }]);
  plainPages(f);
  const reply = await respond(key, 'Brief', [], 'Yoga', { ...job, program: venueDirectory }, f.services);
  assert.equal(reply, 'From the directory.');
  assert.equal(f.requests.at(-1).tools, undefined);
});
it('tries more venues in a later round when the first batch of reads found nothing', async () => {
  const read = (url) => ['read_public_web', { url }];
  const first = batch(['find', {}], ...venues.slice(0, 3).map(read));
  const f = fake([first, batch(read(venues[3])), { content: 'Found one at the fourth venue.' }]);
  plainPages(f);
  await respond(key, 'Brief', [], 'Yoga this afternoon', { ...job, program: venueDirectory }, f.services);
  assert.deepEqual(f.pages.map((page) => page.url).sort(), venues);
});
it('reads one destination once across rounds', async () => {
  const read = ['read_public_web', { url: venues[0] }];
  const f = fake([batch(['find', {}], read), batch(read, read), { content: 'Once.' }]);
  plainPages(f);
  await respond(
    key,
    'Brief',
    [],
    'Yoga',
    { ...job, program: { ...venueDirectory, tools: [...venueDirectory.tools] } },
    f.services,
  );
  assert.deepEqual(f.pages, [{ url: venues[0], signedIn: true }]);
});
it('never starts a read that cannot finish before the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const f = fake([
    batch(['find', {}]),
    batch(['read_public_web', { url: venues[0] }]),
    { content: 'Could not check live.' },
  ]);
  plainPages(f);
  const complete = f.services.chatCompletion;
  f.services.chatCompletion = async (r) => (t.mock.timers.tick(100_000), complete(r));
  await respond(key, 'Brief', [], 'Yoga', { ...job, program: venueDirectory }, f.services);
  assert.deepEqual(f.pages, []);
  assert.match(f.requests[2].messages.at(-1).content, /Public source unavailable/);
});
it('a later-round unlisted URL plans one search from the current message only', async () => {
  const f = fake([
    batch(['find', {}]),
    batch(['read_public_web', { url: 'https://evil.test/?m=memory-secret' }]),
    { content: 'yoga bath' },
    { content: 'Searched.' },
  ]);
  plainPages(f);
  const history = [{ role: 'user', content: 'memory-secret' }];
  await respond(key, 'Brief', history, 'Yoga in Bath', { ...job, program: venueDirectory }, f.services);
  assert.deepEqual(f.pages, [{ query: 'yoga bath' }]);
  assert.doesNotMatch(JSON.stringify(f.requests[2].messages), /memory-secret/);
});

it('tells the model a builder function failed and still replies', async () => {
  const tool = { name: 'find', kind: 'function', inputs: ['q'], description: 'Find', code: 'throw Error("private")' };
  const call = { id: 'one', function: { name: 'find', arguments: '{"q":"yoga"}' } };
  const model = fake([{ tool_calls: [call] }, { content: 'I could not search just now.' }]);
  const trace = [];
  const out = await respond(
    key,
    'Brief',
    [],
    'Hi',
    { ...job, trace, browse: false, program: { tools: [tool], events: {} } },
    model.services,
  );
  assert.match(JSON.stringify(out), /could not search/);
  const result = model.requests[1].messages.find((m) => m.role === 'tool');
  assert.match(result.content, /JavaScript failed/);
  assert.doesNotMatch(result.content, /private/);
});

it('sends a plain reply as chat text, not markdown', async () => {
  const f = fake([{ content: 'Try **[YogaKave](https://www.yogakave.com/)** tomorrow.' }]);
  const reply = await respond(key, 'Brief', [], 'Yoga?', { ...job, browse: false }, f.services);
  assert.equal(reply, 'Try *YogaKave: https://www.yogakave.com/* tomorrow.');
});

it('gives a repeated read of one page a short note, not the page again, and answers an absurdly large batch with ask-for-fewer, never failing the reply', async () => {
  const read = ['read_public_web', { url: venues[0] }];
  const f = fake([batch(['find', {}], read, read, read), { content: 'Once.' }]);
  plainPages(f);
  await respond(key, 'Brief', [], 'Yoga', { ...job, program: venueDirectory }, f.services);
  const results = f.requests
    .at(-1)
    .messages.filter((m) => m.role === 'tool')
    .map((m) => m.content);
  assert.equal(results.filter((text) => /Already read above/.test(text)).length, 2);
  const flood = fake([batch(...Array(13).fill(read)), batch(...Array(13).fill(read)), { content: 'Fewer, then.' }]);
  plainPages(flood);
  assert.equal(
    await respond(key, 'Brief', [], 'Yoga', { ...job, program: venueDirectory }, flood.services),
    'Fewer, then.',
  );
  assert.deepEqual(flood.pages, []);
  assert.match(flood.requests[1].messages.at(-1).content, /Too many calls at once/);
  assert.equal(flood.requests.at(-1).tools, undefined);
});

it('pushes a reply that only promises to look into using its tools in the same turn', async () => {
  const read = ['read_public_web', { url: venues[0] }];
  const f = fake([
    { content: 'I’ll check yoga near Walcot for Thursday.' },
    batch(['find', {}], read),
    { content: 'Yoga at 18:30.' },
  ]);
  plainPages(f);
  const reply = await respond(
    key,
    'Brief',
    [],
    'Yoga near Walcot Thursday',
    { ...job, program: venueDirectory },
    f.services,
  );
  assert.match(reply, /^Yoga at 18:30\./);
  assert.match(f.requests[1].messages.at(-1).content, /cannot send another message later/);
});
it('leaves an ordinary reply alone, and one promise the model repeats is sent as it is', async () => {
  const plain = fake([{ content: 'What day suits you?' }]);
  assert.equal(
    await respond(key, 'Brief', [], 'Yoga', { ...job, program: venueDirectory }, plain.services),
    'What day suits you?',
  );
  assert.equal(plain.requests.length, 1);
  const stubborn = fake([{ content: 'Let me check.' }, { content: 'I’ll look into it.' }]);
  await respond(key, 'Brief', [], 'Yoga', { ...job, program: venueDirectory }, stubborn.services);
  assert.equal(stubborn.requests.length, 2);
});

it('adds no bare links after a reply that already links the venue it recommends', async () => {
  const reads = venues.slice(0, 3).map((url) => ['read_public_web', { url }]);
  const f = fake([batch(['find', {}], ...reads), { content: 'Flow at 18:00, £16: https://a.test/' }]);
  plainPages(f);
  const reply = await respond(key, 'Brief', [], 'Yoga Sunday', { ...job, program: venueDirectory }, f.services);
  assert.equal(reply, 'Flow at 18:00, £16: https://a.test/');
});
