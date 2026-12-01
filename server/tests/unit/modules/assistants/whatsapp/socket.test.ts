/** Offline linked-device flow using genuine Baileys auth data and a synthetic WhatsApp direct message. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ownDataDir } from '../../../support/data-dir.ts';
ownDataDir();
const { control } = await import('../../../../../src/modules/control/service.ts');
const { create } = await import('../../../../../src/modules/assistants/records.ts');
const { connect, acquire, disconnect } = await import('../../../../../src/modules/assistants/whatsapp/store.ts');
const { authentication } = await import('../../../../../src/modules/assistants/whatsapp/auth.ts');
const { savePolicy } = await import('../../../../../src/modules/assistants/whatsapp/policy.ts');
const { incoming, waVersion } = await import('../../../../../src/modules/assistants/whatsapp/socket.ts');
const { flush } = await import('../../../../../src/modules/assistants/whatsapp/outbox.ts');
const { processThread } = await import('../../../../../src/modules/assistants/worker.ts');
const svc = control();
const p = (await svc.project('wa-test')).id;
const { id } = await create(p, { name: 'Muse', instructions: 'Be brief' });
await savePolicy(p, id, { mode: 'all', numbers: [] });
await connect(p, id);
const device = await acquire(await svc.store.get('assistant_device', id), 'first-owner');
it('opens with the WhatsApp Web version WhatsApp currently serves', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('self.x={"client_revision":1056643362}'));
  assert.deepEqual(await waVersion(), [2, 3000, 1056643362]);
});
it('falls back to the bundled version when WhatsApp Web cannot be reached', async (t) => {
  const { DEFAULT_CONNECTION_CONFIG } = await import('baileys');
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('offline');
  });
  assert.deepEqual(await waVersion(), DEFAULT_CONNECTION_CONFIG.version);
});
it('restores binary auth keys and permits one owner at a time', async () => {
  const auth = await authentication(device);
  const bytes = Buffer.from('synthetic session');
  await auth.state.keys.set({ session: { test: bytes } });
  const reopened = await authentication(device);
  const keys = await reopened.state.keys.get('session', ['test']);
  assert.deepEqual(keys.test, bytes);
  assert.deepEqual(reopened.state.creds.noiseKey.public, auth.state.creds.noiseKey.public);
  assert.equal(await acquire(device, 'other-owner'), null);
});
it('handles only new direct messages and sends a saved response once', async () => {
  const peer = '15555550123@s.whatsapp.net';
  const msg = { key: { remoteJid: peer, id: 'w1' }, message: { conversation: 'Hi' } };
  await incoming(device, { type: 'append', messages: [msg] });
  await incoming(device, {
    type: 'notify',
    messages: [
      { ...msg, key: { ...msg.key, fromMe: true } },
      { ...msg, key: { remoteJid: '123@g.us', id: 'group' } },
    ],
  });
  assert.equal((await svc.store.list('assistant_turn', { project: p })).length, 0);
  await incoming(device, { type: 'notify', messages: [msg, msg] });
  const turns = await svc.store.list('assistant_turn', { project: p });
  assert.equal(turns.length, 1);
  await processThread(turns[0].thread, svc, async () => 'Hello');
  const sent = [];
  const transport = {
    sendMessage: async (jid, content) => {
      sent.push([jid, content]);
      return { key: { id: 'sent' } };
    },
  };
  await flush(device, transport);
  await flush(device, transport);
  assert.deepEqual(sent, [[peer, { text: 'Hello' }]]);
  await disconnect(p, id);
  await incoming(device, { type: 'notify', messages: [{ ...msg, key: { ...msg.key, id: 'late' } }] });
  assert.equal((await svc.store.list('assistant_turn', { project: p })).length, 1);
  assert.equal((await svc.store.list('assistant_device_key', { project: p })).length, 0);
});

it('keeps Signal session diagnostics out of both worker output streams', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = `
    const {createRequire}=require('node:module');
    const signal=createRequire(require.resolve('baileys'))('libsignal');
    const record=Object.create(signal.SessionRecord.prototype);
    const session={indexInfo:{closed:-1},currentRatchet:{rootKey:'OUTPUT-CANARY'}};
    record.closeSession(session);
    record.closeSession(session);
    record.openSession(session);
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: new URL('../../../../../', import.meta.url),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /OUTPUT-CANARY/);
});

it('binds calendar commands and replies to the verified sender when a phone number is reassigned', async () => {
  const project = (await svc.project('calendar-lids')).id;
  const a = await create(project, { name: 'Calendar', instructions: 'Brief', connections: ['googlecalendar'] });
  await savePolicy(project, a.id, { mode: 'all', numbers: [] });
  await connect(project, a.id);
  const d = await acquire(await svc.store.get('assistant_device', a.id), 'owner');
  const phone = '15555550123@s.whatsapp.net';
  const send = (messageId, remoteJid, remoteJidAlt) =>
    incoming(d, {
      type: 'notify',
      messages: [
        {
          key: { id: messageId, remoteJid, remoteJidAlt },
          message: { conversation: '/calendar disconnect' },
        },
      ],
    });
  await send('owner', '100:4@lid', phone);
  const [original] = await svc.store.list('assistant_turn', { project });
  await svc.store.transact((tx) =>
    tx.put('assistant_calendar', original.calendarIdentity, {
      id: original.calendarIdentity,
      project,
      assistant: a.id,
      generation: d.generation,
      state: 'active',
      account: 'fixture',
    }),
  );
  await send('reassigned', phone, '200@lid');
  await send('unidentified', phone, undefined);
  assert.ok(await svc.store.get('assistant_calendar', original.calendarIdentity));
  const targets = [];
  await flush(d, {
    sendMessage: async (jid, content) => {
      targets.push([jid, content.text]);
      return { key: { id: 'ok' } };
    },
  });
  assert.deepEqual(
    targets.map(([jid]) => jid),
    ['100@lid', '200@lid', phone],
  );
  assert.match(targets.at(-1)[1], /verify your WhatsApp identity/);
  await send('original-again', phone, '100@lid');
  assert.equal(await svc.store.get('assistant_calendar', original.calendarIdentity), null);
  await disconnect(project, a.id);
});
it('reconciles an abandoned send on the same socket without resending the message', async (t) => {
  const project = (await svc.project('same-owner-recovery')).id;
  const a = await create(project, { name: 'Assistant', instructions: 'Brief' });
  await savePolicy(project, a.id, { mode: 'all', numbers: [] });
  await connect(project, a.id);
  const d = await acquire(await svc.store.get('assistant_device', a.id), 'owner');
  const { submit } = await import('../../../../../src/modules/assistants/inbox.ts');
  const result = await submit(
    project,
    a.id,
    'whatsapp',
    { contact: 'fixture', messageId: 'one', text: 'Hi' },
    svc.store,
    d,
  );
  const turn = await svc.store.get('assistant_turn', result.id);
  await processThread(turn.thread, svc, async () => 'Hello');
  let sends = 0;
  const socket = {
    sendMessage: async () => {
      sends++;
      t.mock.method(
        svc.store,
        'transact',
        async () => {
          throw Error('receipt write failed');
        },
        { times: 1 },
      );
      return { key: { id: 'accepted' } };
    },
  };
  await assert.rejects(flush(d, socket), /receipt write failed/);
  await flush(d, socket);
  const uncertain = await svc.store.get('assistant_delivery', turn.id);
  assert.equal(uncertain.uncertain, true);
  const { acknowledge } = await import('../../../../../src/modules/assistants/whatsapp/outbox.ts');
  const ack = [{ key: { fromMe: true, id: uncertain.providerId }, update: { status: 2 } }];
  await acknowledge(d, ack);
  await acknowledge(d, ack);
  assert.equal((await svc.store.get('assistant_delivery', turn.id)).state, 'submitted');
  assert.equal(sends, 1);
  await disconnect(project, a.id);
});

/** A linked device on its own project, with one inbound message answered by `answer` and the turn that holds it. */
async function answered(name, messageId, answer) {
  const project = (await svc.project(name)).id;
  const a = await create(project, { name: 'Muse', instructions: 'Be brief' });
  await savePolicy(project, a.id, { mode: 'all', numbers: [] });
  await connect(project, a.id);
  const d = await acquire(await svc.store.get('assistant_device', a.id), 'owner');
  const key = { remoteJid: '15555550199@s.whatsapp.net', id: messageId };
  await incoming(d, { type: 'notify', messages: [{ key, message: { conversation: 'Thanks, booked!' } }] });
  const [turn] = await svc.store.list('assistant_turn', { project });
  await processThread(turn.thread, svc, answer);
  return { d, key, project, turn: await svc.store.get('assistant_turn', turn.id) };
}
/** A transport that records every send; `fail` rejects the sends it matches. */
function recorder(fail = (_content) => false) {
  const sent = [];
  const sendMessage = async (jid, content) => {
    sent.push([jid, content]);
    if (fail(content)) throw Error('reaction refused');
    return { key: { id: 'sent-' + sent.length } };
  };
  return { sent, sendMessage };
}

it("reacts to the contact's own message just before the reply, and only once", async () => {
  const { d, key } = await answered('wa-react', 'in-1', async () => '[react:🎉] Lovely, see you there.');
  const transport = recorder();
  await flush(d, transport);
  await flush(d, transport);
  const reactKey = { remoteJid: key.remoteJid, fromMe: false, id: 'in-1' };
  assert.deepEqual(transport.sent, [
    [key.remoteJid, { react: { text: '🎉', key: reactKey } }],
    [key.remoteJid, { text: 'Lovely, see you there.' }],
  ]);
});

it('still delivers the reply when the reaction is refused', async () => {
  const { d, key, project } = await answered('wa-react-fail', 'in-2', async () => '[react:👍] Done.');
  const transport = recorder((content) => 'react' in content);
  await flush(d, transport);
  assert.deepEqual(transport.sent.at(-1), [key.remoteJid, { text: 'Done.' }]);
  const [delivery] = await svc.store.list('assistant_delivery', { project });
  assert.notEqual(delivery.state, 'queued');
});

it('sends only the reply when the model asked for no reaction or one that is not allowed', async () => {
  const { d, key } = await answered('wa-react-none', 'in-3', async () => '[react:🖕] The class is at 18:00.');
  const transport = recorder();
  await flush(d, transport);
  assert.deepEqual(transport.sent, [[key.remoteJid, { text: 'The class is at 18:00.' }]]);
});

it("keeps the contact's message id sealed, never in the clear", async () => {
  const { turn, project } = await answered('wa-react-seal', 'in-secret-4', async () => 'Ok.');
  assert.ok(turn.inbound);
  const rows = [turn, ...(await svc.store.list('assistant_delivery', { project }))];
  assert.doesNotMatch(JSON.stringify(rows), /in-secret-4/);
});
