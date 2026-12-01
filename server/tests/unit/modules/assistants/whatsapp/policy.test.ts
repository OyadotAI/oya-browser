/** Exercise sender authorization at admission, model claim and delivery with a synthetic linked device. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ownDataDir } from '../../../support/data-dir.ts';
ownDataDir();
const { control } = await import('../../../../../src/modules/control/service.ts');
const { create, list } = await import('../../../../../src/modules/assistants/records.ts');
const { incoming } = await import('../../../../../src/modules/assistants/whatsapp/socket.ts');
const { readPolicy, savePolicy } = await import('../../../../../src/modules/assistants/whatsapp/policy.ts');
const { connect, disconnect, acquire, register } =
  await import('../../../../../src/modules/assistants/whatsapp/store.ts');
const { flush } = await import('../../../../../src/modules/assistants/whatsapp/outbox.ts');
const { processThread } = await import('../../../../../src/modules/assistants/worker.ts');
const svc = control();
const digits = '447700900123',
  peer = digits + '@s.whatsapp.net';
/** Isolate the device and project for each real inbox and outbox check. */
async function fixture() {
  const project = (await svc.project(randomUUID())).id;
  const { id } = await create(project, { name: 'Private assistant', instructions: 'Be brief' });
  await connect(project, id);
  const device = await acquire(await svc.store.get('assistant_device', id), 'qa');
  await register(device, 'ready');
  const set = (mode, numbers = []) => savePolicy(project, id, { mode, numbers });
  const send = (remoteJid, remoteJidAlt?, text = 'Hi') =>
    incoming(device, {
      type: 'notify',
      messages: [{ key: { remoteJid, remoteJidAlt, id: randomUUID() }, message: { conversation: text } }],
    });
  const turns = () => svc.store.list('assistant_turn', { project });
  return { project, id, device, set, send, turns };
}
it('new registrations are quiet and an unchanged registered legacy number retains all', async () => {
  const f = await fixture();
  assert.equal((await readPolicy(f.project, f.id)).mode, 'nobody');
  await f.send(peer, undefined, 'forget me');
  assert.deepEqual(await f.turns(), []);
  await svc.store.transact(async (tx) => {
    const d = await tx.get('assistant_device', f.id);
    delete d.privateByDefault;
    tx.put('assistant_device', f.id, d);
  });
  assert.equal((await readPolicy(f.project, f.id)).mode, 'all');
  await f.send(peer);
  assert.equal((await f.turns()).length, 1);
});
it('saves normalized private numbers, preserves invalid edits and retains choices across reconnect', async () => {
  const f = await fixture();
  const wanted = { mode: 'allowlist', numbers: ['+' + digits] };
  assert.deepEqual(await f.set('allowlist', ['+44 (7700) 900123', '+' + digits]), wanted);
  await assert.rejects(f.set('allowlist', ['+' + digits, 'local']), /line 2/);
  assert.deepEqual(await readPolicy(f.project, f.id), wanted);
  assert(!JSON.stringify(await list(f.project)).includes(digits));
  assert(!JSON.stringify(await svc.store.get('assistant', f.id)).includes(digits));
  await assert.rejects(readPolicy('other-project', f.id), /not found/);
  await disconnect(f.project, f.id);
  await connect(f.project, f.id);
  assert.deepEqual(await readPolicy(f.project, f.id), wanted);
});
it('only an authenticated direct phone or LID alternate can match an allow list', async () => {
  const f = await fixture();
  await f.set('allowlist');
  await f.send(peer);
  await f.set('allowlist', ['+' + digits]);
  await f.send(digits + '@lid');
  await f.send('123@g.us', peer);
  await f.send('44111222@s.whatsapp.net', peer, 'forget me');
  assert.deepEqual(await f.turns(), []);
  await f.send(digits + ':3@s.whatsapp.net');
  await f.send('9988@lid', peer);
  assert.equal((await f.turns()).length, 2);
  assert(!JSON.stringify(await f.turns()).includes(digits));
});
it('tightening the policy blocks previously queued model work and unsent replies', async () => {
  const f = await fixture();
  await f.set('all');
  await f.send(peer);
  const [t] = await f.turns();
  await f.set('nobody');
  let calls = 0;
  await processThread(t.thread, svc, async () => {
    calls++;
    return 'unexpected';
  });
  assert.equal(calls, 0);
  await f.set('allowlist', ['+' + digits]);
  await f.send('9988@lid', peer, 'forget me');
  assert.equal((await svc.store.list('assistant_delivery', { project: f.project })).length, 1);
  await f.set('allowlist', []);
  await flush(f.device, { sendMessage: () => assert.fail('blocked send') });
  assert.equal((await svc.store.list('assistant_delivery', { project: f.project })).length, 0);
});

it('draining an unlinked turn leaves the removed device absent', async () => {
  const f = await fixture();
  await f.set('all');
  await f.send(peer);
  const [turn] = await f.turns();
  await disconnect(f.project, f.id);
  await processThread(turn.thread, svc, async () => assert.fail('unlinked model call'));
  assert.equal(await svc.store.get('assistant_device', f.id), null);
});
it('unknown fields cannot broaden the policy', async () => {
  const f = await fixture();
  await assert.rejects(savePolicy(f.project, f.id, { mode: 'all', numbers: [], unknown: true }), /Invalid/);
  assert.equal((await readPolicy(f.project, f.id)).mode, 'nobody');
});
it('a restriction saved during a model call suppresses the answer and the memory update', async () => {
  const f = await fixture();
  await f.set('all');
  await f.send(peer);
  const [turn] = await f.turns();
  await processThread(turn.thread, svc, async () => {
    await f.set('nobody');
    return 'late reply';
  });
  assert.equal((await svc.store.list('assistant_delivery', { project: f.project })).length, 0);
  assert.equal((await svc.store.get('assistant_thread', turn.thread)).value, undefined);
});
