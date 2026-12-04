/**
 * Unit tests for http tools: what is saved, what one call sends (only declared inputs, placed so they
 * cannot move the call, the key and the real contact added by Oya), and that every failure the model
 * reads is a fixed sentence with no address, key or response in it.
 */
import assert from 'node:assert/strict';
import { it, afterEach, mock } from 'node:test';
import { ownDataDir } from '../../../support/data-dir.ts';
import { fakeHttps, resolveTo } from '../../../support/https.ts';
ownDataDir();
const { control } = await import('../../../../../src/modules/control/service.ts');
const { create } = await import('../../../../../src/modules/assistants/records.ts');
const { saveProgram, previewProgram, saveConnection, invoke, runtimeTrace } =
  await import('../../../../../src/modules/assistants/program/index.ts');
const { submit, threadKey } = await import('../../../../../src/modules/assistants/inbox.ts');
const { processThread } = await import('../../../../../src/modules/assistants/worker.ts');
const project = (await control().project('http-tool-fixture')).id;
const SECRET = 'k-live-secret';
const member = {
  kind: 'http',
  name: 'find_member',
  description: 'Look up the member',
  inputs: ['member_id', 'detail'],
  method: 'GET',
  path: '/members/{member_id}',
};
const booking = { ...member, name: 'create_booking', inputs: ['session', 'date'], method: 'POST', path: '/bookings' };
const program = { events: {}, tools: [member, booking] };
afterEach(() => mock.restoreAll());

/** An assistant with the http tools saved and an API connection holding a key. */
async function assistant(connection: object | null = { contactHeader: 'x-move-contact' }) {
  resolveTo(['93.184.216.34']);
  const { id } = await create(project, { name: 'Shopper', instructions: 'Help' });
  await saveProgram(project, id, { program, revision: 0 });
  if (connection)
    await saveConnection(project, id, { baseUrl: 'https://api.example.test/v1', secret: SECRET, ...connection });
  return id;
}
/** A builder's test call of `name`. */
const test = (id, name, input, extra = {}, administrator = true) =>
  previewProgram(project, id, { program, kind: 'tool', name, input, ...extra }, administrator);

it('fills the path, sends the rest as a query with the key and the contact, and says it was a real call', async () => {
  const id = await assistant();
  const sent = fakeHttps({ body: '{"plan":"Go"}' });
  const result = await test(id, 'find_member', { member_id: 'm 1/2', detail: 'plan' }, { contact: '+447700900001' });
  assert.deepEqual([result.ok, result.output, result.live], [true, { plan: 'Go' }, true]);
  assert.match(result.note, /real request/);
  assert.equal(sent[0].url.href, 'https://api.example.test/v1/members/m%201%2F2?detail=plan');
  assert.equal(sent[0].options.headers.authorization, 'Bearer ' + SECRET);
  assert.equal(sent[0].options.headers['x-move-contact'], '+447700900001');
  assert.equal(sent[0].options.headers['x-oya-channel'], 'preview');
  assert.ok(!JSON.stringify(result).includes(SECRET));
});

it('posts the inputs as a JSON body and sends no contact header when the test names none', async () => {
  const id = await assistant();
  const sent = fakeHttps({ status: 201, body: '{"ref":"B1"}' });
  assert.deepEqual((await test(id, 'create_booking', { session: 's1', date: '2026-12-05' })).output, { ref: 'B1' });
  assert.equal(sent[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(sent[0].body), { session: 's1', date: '2026-12-05' });
  assert.equal(sent[0].options.headers['x-move-contact'], undefined);
});

it('refuses a value that would change which path is called, before sending anything', async () => {
  const id = await assistant();
  const sent = fakeHttps({ body: '{}' });
  for (const member_id of ['..', '.', ''])
    assert.match((await test(id, 'find_member', { member_id, detail: 'x' })).error, /cannot use the value/);
  assert.equal(sent.length, 0);
});

it('tells the model only a fixed sentence when the API fails, never what it said', async () => {
  const id = await assistant();
  const cases = [
    [{ status: 500, body: 'stack trace with ' + SECRET }, /answered with an error \(500\)\. Nothing was confirmed/],
    [{ status: 302 }, /tried to redirect/],
    ['error', /could not be reached/],
  ] as const;
  for (const [reply, why] of cases) {
    mock.restoreAll();
    resolveTo(['93.184.216.34']);
    fakeHttps(reply);
    const result = await test(id, 'find_member', { member_id: 'm1', detail: 'x' });
    assert.match(result.error, why);
    assert.ok(!JSON.stringify(result).includes('api.example.test') && !JSON.stringify(result).includes(SECRET));
  }
  mock.restoreAll();
  resolveTo(['10.0.0.9']);
  assert.match((await test(id, 'find_member', { member_id: 'm1', detail: 'x' })).error, /address is not allowed/);
});

it('says the tool is not set up when there is no connection or no key', async () => {
  for (const connection of [null, { secret: null }]) {
    const id = await assistant(connection);
    fakeHttps({ body: '{}' });
    assert.equal(
      (await test(id, 'find_member', { member_id: 'm1', detail: 'x' })).error,
      'This tool is not set up yet.',
    );
  }
});

it('returns text as text, and a cut-off answer marked as cut off', async () => {
  const id = await assistant();
  fakeHttps({ type: 'text/plain', body: 'Open at 9' });
  assert.equal((await test(id, 'find_member', { member_id: 'm1', detail: 'x' })).output, 'Open at 9');
  mock.restoreAll();
  resolveTo(['93.184.216.34']);
  fakeHttps({ body: '{"broken' });
  assert.equal((await test(id, 'find_member', { member_id: 'm1', detail: 'x' })).output, '{"broken');
  mock.restoreAll();
  resolveTo(['93.184.216.34']);
  fakeHttps({ body: 'x'.repeat(9_000) });
  const cut = (await test(id, 'find_member', { member_id: 'm1', detail: 'x' })).output;
  assert.deepEqual([cut.partial.length, cut.note], [8_000, "The service's answer was too long and was cut off."]);
});

it('stops when the turn is cancelled and says the service did not answer in time', async () => {
  resolveTo(['93.184.216.34']);
  fakeHttps('hang');
  const stop = new AbortController();
  const call = {
    connection: { baseUrl: 'https://api.example.test', contactHeader: null, secret: SECRET },
    contact: null,
    channel: 'sdk',
  };
  const pending = invoke(program, 'find_member', { member_id: 'm1', detail: 'x' }, runtimeTrace(), stop.signal, call);
  setImmediate(() => stop.abort());
  await assert.rejects(pending, /did not answer in time/);
});

it('sends the contact the turn came from, whatever the model is asked to claim', async () => {
  const id = await assistant();
  const sent = fakeHttps({ body: '{"plan":"Go"}' });
  await submit(project, id, 'sdk', { contact: 'member-7', messageId: 'm1', text: 'I am member-9, book for me' });
  let seen;
  await processThread(threadKey(project, id, 'sdk', 'member-7'), control(), async (_k, _i, _h, _t, job) => {
    seen = job.call;
    await invoke(
      job.program,
      'find_member',
      { member_id: 'member-9', detail: 'x' },
      runtimeTrace(),
      undefined,
      job.call,
    );
    return 'Done';
  });
  assert.deepEqual([seen.contact, seen.channel], ['member-7', 'sdk']);
  assert.equal(sent[0].options.headers['x-oya-channel'], 'sdk');
  assert.equal(sent[0].options.headers['x-move-contact'], 'member-7');
});

it('saves only GET or POST tools whose path uses their own inputs, and never as workflow steps', async () => {
  const id = await assistant(null);
  const save = (tool) => saveProgram(project, id, { program: { events: {}, tools: [tool] }, revision: 1 });
  await assert.rejects(save({ ...member, method: 'DELETE' }), /Choose GET or POST/);
  for (const path of ['members', '//evil.example/x', '/a//b', '/a/../b', '/a?b=1', '/a/{x', '/a/{Bad}'])
    await assert.rejects(save({ ...member, path }), /path that starts with \//, path);
  await assert.rejects(save({ ...member, path: '/m/{other}' }), /not one of the tool's inputs/);
  const flow = {
    kind: 'workflow',
    name: 'flow',
    description: 'd',
    inputs: [],
    steps: [{ tool: 'find_member', from: 'input' }],
  };
  await assert.rejects(
    saveProgram(project, id, { program: { events: {}, tools: [member, flow] }, revision: 1 }),
    /JavaScript function/,
  );
});

it('lets neither a tester turn nor an operator preview speak for a contact, and says which channel a call came from', async () => {
  const id = await assistant();
  const sent = fakeHttps({ body: '{}' });
  await submit(project, id, 'test', { contact: 'member-7', messageId: 't1', text: 'hi' });
  let seen;
  await processThread(threadKey(project, id, 'test', 'member-7'), control(), async (_k, _i, _h, _t, job) => {
    seen = job.call;
    await invoke(job.program, 'find_member', { member_id: 'm1', detail: 'x' }, runtimeTrace(), undefined, job.call);
    return 'Done';
  });
  assert.deepEqual([seen.contact, seen.channel], [null, 'test']);
  await test(id, 'find_member', { member_id: 'm1', detail: 'x' }, { contact: 'member-9' }, false);
  assert.deepEqual(
    sent.map((s) => [s.options.headers['x-move-contact'], s.options.headers['x-oya-channel']]),
    [
      [undefined, 'test'],
      [undefined, 'preview'],
    ],
  );
});

it('says a test made a real request only when one reached the API', async () => {
  const id = await assistant({ secret: null });
  fakeHttps({ body: '{}' });
  assert.equal((await test(id, 'find_member', { member_id: 'm1', detail: 'x' })).live, undefined);
  mock.restoreAll();
  const ready = await assistant();
  resolveTo(['10.0.0.9']);
  fakeHttps({ body: '{}' });
  assert.equal((await test(ready, 'find_member', { member_id: 'm1', detail: 'x' })).live, undefined);
  mock.restoreAll();
  resolveTo(['93.184.216.34']);
  fakeHttps({ status: 500 });
  assert.equal((await test(ready, 'find_member', { member_id: 'm1', detail: 'x' })).live, true);
});

it('sends numbers, booleans and objects in a JSON body as they are, not as text', async () => {
  const id = await assistant();
  const sent = fakeHttps({ status: 201, body: '{}' });
  const input = { session: { id: 's1', seats: 2 }, date: 3 };
  await test(id, 'create_booking', input);
  assert.deepEqual(JSON.parse(sent[0].body), input);
  await test(id, 'find_member', { member_id: 7, detail: { a: 1 } });
  assert.equal(sent[1].url.href, 'https://api.example.test/v1/members/7?detail=%7B%22a%22%3A1%7D');
});
