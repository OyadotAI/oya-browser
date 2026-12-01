/** Synthetic WhatsApp identities and provider responses exercise the real transactional consent and revocation lifecycle. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ownDataDir } from '../../../support/data-dir.ts';
ownDataDir();
const { control } = await import('../../../../../src/modules/control/service.ts');
const { create, change } = await import('../../../../../src/modules/assistants/records.ts');
const { calendarReply, begin, confirmation, consentName, recoverCalendars, mayRead } =
  await import('../../../../../src/modules/assistants/calendar/store.ts');
it('requires both OAuth and the same sender; disables and revokes consent after a definition edit', async () => {
  Object.assign(process.env, {
    COMPOSIO_API_KEY: 'fixture',
    COMPOSIO_GOOGLECALENDAR_AUTH_CONFIG_ID: 'fixture',
    OYA_ASSISTANTS_PUBLIC_URL: 'https://preview.test',
  });
  const store = control().store,
    p = (await control().project('test')).id;
  const a = await create(p, { name: 'Muse', instructions: 'Brief', connections: ['googlecalendar'] });
  const turn = {
    id: 'turn-a',
    channel: 'whatsapp',
    identity: 'sender-a',
    calendarIdentity: 'lid-a',
    assistant: a.id,
    project: p,
    generation: 'g',
  };
  await store.transact((tx) => {
    tx.put('assistant_device', a.id, { id: a.id, project: p, generation: 'g' });
    tx.put('assistant_turn', turn.id, { ...turn, state: 'running' });
  });
  let callback = '',
    revoked = '',
    reads = 0;
  const provider = {
    link: async (id, url) => {
      assert.match(id, /^[a-f0-9]{64}$/);
      callback = url;
      return { account: 'ca_fixture', url: 'https://connect.composio.dev/fixture' };
    },
    active: async () => true,
    next: async () => {
      reads++;
      return 'Design review · Tue 11 AM UTC';
    },
    revokeUser: async () => {},
    revoke: async (id) => {
      revoked = id;
    },
  };
  const ask = () => calendarReply(turn, 'What’s my next meeting?', provider);
  const invite = (await ask()).reply.split('/').at(-1);
  assert.equal(await consentName(invite), 'Muse');
  assert.match(await begin(invite, provider), /connect.composio.dev/);
  await assert.rejects(begin(invite, provider));
  assert.match((await ask()).reply, /Finish connecting/);
  const back = callback.split('/').at(-1);
  const code = await confirmation(back, provider);
  await assert.rejects(confirmation(back, provider));
  const other = await calendarReply(
    { ...turn, identity: 'sender-a', calendarIdentity: 'lid-b' },
    '/calendar confirm ' + code,
    provider,
  );
  assert.match(other.reply, /invalid/);
  assert.match((await calendarReply(turn, '/calendar confirm ' + code, provider)).reply, /Calendar connected/);
  const read = await ask();
  assert.match(read.reply, /Design review/);
  assert.equal(reads, 1);
  assert.ok(await mayRead(store, read.fence));
  await change(p, a.id, { name: a.name, instructions: a.instructions, connections: ['hackernews'] });
  assert.ok(!(await mayRead(store, read.fence)));
  assert.match((await ask()).reply, /disabled/);
  delete process.env.OYA_ASSISTANTS_PUBLIC_URL;
  try {
    await recoverCalendars(provider);
  } finally {
    process.env.OYA_ASSISTANTS_PUBLIC_URL = 'https://preview.test';
  }
  assert.equal(revoked, 'ca_fixture');
  assert.equal(reads, 1);
});
it('revokes on inbound disconnect before a pending lookup can publish and hides private chat receipts', async (t) => {
  const { submit, message } = await import('../../../../../src/modules/assistants/inbox.ts');
  const { processThread } = await import('../../../../../src/modules/assistants/worker.ts');
  const { unpack } = await import('../../../../../src/modules/assistants/records.ts');
  const { composio } = await import('../../../../../src/modules/assistants/calendar/provider.ts');
  const store = control().store,
    project = (await control().project('privacy-fixture')).id;
  const a = await create(project, { name: 'Calendar', instructions: 'Text briefly', connections: ['googlecalendar'] });
  const d = {
    id: a.id,
    project,
    generation: 'linked',
    token: 'owner',
    until: Date.now() + 60000,
    registered: true,
    state: 'ready',
  };
  await store.transact((tx) => tx.put('assistant_device', d.id, d));
  const send = (text, id) =>
    submit(
      project,
      a.id,
      'whatsapp',
      { contact: 'person', address: 'fixture@s.whatsapp.net', messageId: id, text },
      store,
      { ...d, senderLid: '12345@lid' },
    );
  const first = await send('What is my next meeting?', 'ask');
  const turn = await store.get('assistant_turn', first.id);
  await store.transact((tx) =>
    tx.put('assistant_calendar', turn.calendarIdentity, {
      id: turn.calendarIdentity,
      contactThread: turn.identity,
      user: 'owner',
      project,
      assistant: a.id,
      generation: d.generation,
      state: 'active',
      account: 'ca_private',
    }),
  );
  t.mock.method(composio, 'active', async () => true);
  t.mock.method(composio, 'next', async () => 'Private event title at 11am');
  await processThread(turn.thread);
  assert.equal((await message(project, a.id, first.id)).reply, null);
  const delivery = await store.get('assistant_delivery', first.id);
  assert.equal(unpack('wa-reply', delivery), 'Private event title at 11am');
  assert.equal((await store.get('assistant_thread', turn.thread)).value, undefined);
  let release, start;
  const entered = new Promise((resolve) => {
    start = resolve;
  });
  t.mock.method(composio, 'next', () => {
    start();
    return new Promise((resolve) => {
      release = resolve;
    });
  });
  const second = await send('What is my next meeting?', 'ask-again');
  const pending = processThread(turn.thread);
  await entered;
  await store.transact(async (tx) => {
    for (const id of [project, turn.identity]) {
      await tx.get('assistant_quota', id);
      tx.put('assistant_quota', id, { id, project, used: 1000000, expiresAt: Date.now() + 60000 });
    }
  });
  const closed = await send('Disconnect my calendar', 'revoke');
  assert.equal(closed.state, 'completed');
  release('Late private event title');
  await pending;
  assert.equal((await message(project, a.id, second.id)).state, 'failed');
  assert.equal(await store.get('assistant_delivery', second.id), null);
  await store.transact(async (tx) => {
    for (const id of [project, turn.identity]) await tx.delete('assistant_quota', id);
  });
  const command = await send('/calendar confirm example-private-proof', 'proof');
  const replay = await send('/calendar confirm example-private-proof', 'proof');
  assert.equal(command.id, replay.id);
  assert.doesNotMatch(JSON.stringify(await message(project, a.id, command.id)), /example-private-proof/);
});
it('redacts a private calendar request throughout lease recovery', async () => {
  const { submit, message } = await import('../../../../../src/modules/assistants/inbox.ts');
  const { processThread } = await import('../../../../../src/modules/assistants/worker.ts');
  const project = (await control().project('recovery-privacy')).id;
  const store = control().store;
  const assistant = await create(project, { name: 'Assistant', instructions: 'Brief' });
  const d = {
    id: assistant.id,
    project,
    generation: 'calendar',
    token: 'owner',
    until: Date.now() + 60000,
    registered: true,
    state: 'ready',
  };
  await store.transact((tx) => tx.put('assistant_device', d.id, d));
  const turn = await submit(
    project,
    d.id,
    'whatsapp',
    { contact: 'sample', messageId: 'once', text: 'Check my calendar for private-note' },
    store,
    d,
  );
  assert.equal(turn.text, '[Private calendar request]');
  const row = await store.get('assistant_turn', turn.id);
  await store.transact(async (tx) => {
    const thread = await tx.get('assistant_thread', row.thread);
    tx.put('assistant_thread', thread.id, { ...thread, state: 'running', until: 0 });
  });
  await processThread(row.thread);
  const receipt = await message(project, d.id, turn.id);
  assert.equal(receipt.state, 'failed');
  assert.equal(receipt.text, '[Private calendar request]');
  assert.equal(receipt.reply, null);
  assert.equal(receipt.trace, undefined);
});

it('resumes a sealed Jira issue after matching sender and app proof, then revokes Jira independently', async () => {
  const { consentDetails, confirmationDetails } =
    await import('../../../../../src/modules/assistants/calendar/store.ts');
  Object.assign(process.env, {
    COMPOSIO_API_KEY: 'fixture',
    COMPOSIO_JIRA_AUTH_CONFIG_ID: 'auth-jira',
    COMPOSIO_CLICKUP_AUTH_CONFIG_ID: 'auth-clickup',
    OYA_ASSISTANTS_PUBLIC_URL: 'https://preview.test',
  });
  const store = control().store,
    project = (await control().project('private-apps')).id;
  const agent = await create(project, { name: 'Work', instructions: 'Brief', connections: ['jira', 'clickup'] });
  const turn = {
    id: 'turn-jira',
    identity: 'sender',
    calendarIdentity: 'stable',
    generation: 'gen',
    channel: 'whatsapp',
    project,
    assistant: agent.id,
  };
  await store.transact((tx) => {
    tx.put('assistant_device', agent.id, { id: agent.id, project, generation: 'gen' });
    tx.put('assistant_turn', turn.id, { ...turn, state: 'running' });
  });
  let callback = '',
    reads = 0;
  const provider = {
    link: async (_user, url, app) => {
      assert.equal(app, 'jira');
      callback = url;
      return { account: 'ca_jira', url: 'https://connect.composio.dev/fake' };
    },
    active: async (row) => row.app === 'jira',
    next: async (row, id) => {
      assert.equal(row.account, 'ca_jira');
      assert.equal(id, 'OPS-42');
      reads++;
      return 'OPS-42 · In progress';
    },
  };
  const send = (target, text) => calendarReply(target, text, provider);
  const ticket = (await send(turn, '/jira OPS-42')).reply.split('/').at(-1);
  assert.deepEqual(await consentDetails(ticket), { name: 'Work', app: 'jira' });
  await begin(ticket, provider);
  const { code, app } = await confirmationDetails(callback.split('/').at(-1), provider);
  assert.equal(app, 'jira');
  assert.match((await send({ ...turn, calendarIdentity: 'other' }, '/jira confirm ' + code)).reply, /invalid/);
  assert.match((await send(turn, '/clickup confirm ' + code)).reply, /invalid/);
  assert.equal(reads, 0);
  const result = await send(turn, '/jira confirm ' + code);
  assert.equal(result.reply, 'OPS-42 · In progress');
  assert.ok(await mayRead(store, result.fence));
  assert.equal(reads, 1);
  await change(project, agent.id, { name: 'Work', instructions: 'Brief', connections: ['clickup'] });
  assert.equal(await mayRead(store, result.fence), false);
});

it('malformed private proofs and negative issue requests bypass external reads and ordinary history', async () => {
  const { submit } = await import('../../../../../src/modules/assistants/inbox.ts');
  const { appIntent, privateChannelHelp } = await import('../../../../../src/modules/assistants/calendar/apps.ts');
  const project = (await control().project('private-routing')).id;
  const agent = await create(project, { name: 'Private', instructions: 'Test' });
  const proof = '/gmail confirm sensitive_proof\nextra note';
  const turn = { channel: 'whatsapp', calendarIdentity: 'sender' };
  for (const text of [proof, 'Don’t look up Jira OPS-42', '/facebook please post']) {
    assert.equal(appIntent(text).kind, 'usage');
    assert.match((await calendarReply(turn, text)).reply, /To use this connection/);
  }
  for (const channel of ['sdk', 'test', 'webhook']) {
    const receipt = await submit(project, agent.id, channel, {
      contact: 'self',
      messageId: 'fixture-' + channel,
      text: proof,
    });
    assert.equal(receipt.reply, privateChannelHelp);
    assert.ok(!JSON.stringify(receipt).includes('sensitive_proof'));
    assert.equal(receipt.state, 'completed');
  }
});

it('keeps negative Calendar requests private without starting a read', async () => {
  const turn = { channel: 'whatsapp', calendarIdentity: 'sender' };
  assert.match((await calendarReply(turn, 'Don’t check my calendar')).reply, /send \/calendar/);
});
