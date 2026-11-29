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
  await change(p, a.id, { name: a.name, instructions: a.instructions, connections: [] });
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
  const d = { id: a.id, project, generation: 'linked', token: 'owner', until: Date.now() + 60000, state: 'ready' };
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
