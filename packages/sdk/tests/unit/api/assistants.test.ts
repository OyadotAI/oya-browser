/** The SDK connects the caller's own WhatsApp device through the assistant's administration endpoints. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { client } from '../support/fake-fetch.ts';

it('pairs, polls and unlinks one assistant using the same encoded identifier', async () => {
  const path = '/api/assistants/my%20assistant/whatsapp';
  const device = { state: 'pairing', qr: 'synthetic-pairing-data' };
  const { oya, calls } = client({
    ['POST ' + path]: { body: device },
    ['GET ' + path]: { body: { state: 'ready', qr: null } },
    ['DELETE ' + path]: {},
  });
  assert.deepEqual(await oya.assistants.connectWhatsApp('my assistant'), device);
  assert.equal((await oya.assistants.whatsAppStatus('my assistant')).state, 'ready');
  await oya.assistants.disconnectWhatsApp('my assistant');
  assert.deepEqual(
    calls.map((c) => c.method),
    ['POST', 'GET', 'DELETE'],
  );
});
it('loads, saves, and tests an assistant program using an encoded ID', async () => {
  const url = '/api/assistants/my%20assistant/program';
  const saved = { program: { events: {}, tools: [] }, revision: 0 };
  const { oya, calls } = client({
    ['GET ' + url]: { body: saved },
    ['PUT ' + url]: { body: { ...saved, revision: 1 } },
    ['POST ' + url + '/test']: { body: { ok: true, output: 'hi', trace: [] } },
  });
  assert.deepEqual(await oya.assistants.getProgram('my assistant'), saved);
  assert.equal((await oya.assistants.saveProgram('my assistant', saved)).revision, 1);
  assert.equal(
    (
      await oya.assistants.testProgram('my assistant', {
        program: saved.program,
        kind: 'tool',
        name: 'welcome',
        input: {},
      })
    ).output,
    'hi',
  );
  assert.equal(calls.length, 3);
});
it('deletes the shared skill through its encoded project-library resource', async () => {
  const url = '/api/assistants/skills/a%20skill';
  const { oya, calls } = client({ ['DELETE ' + url]: {} });
  await oya.assistants.deleteSkill('a skill');
  assert.equal(calls[0].method, 'DELETE');
});

it('loads and saves a private WhatsApp reply policy for an encoded assistant id', async () => {
  const url = '/api/assistants/my%20assistant/whatsapp/reply-policy';
  const desired = { mode: 'allowlist' as const, numbers: ['+447700900123'] };
  const { oya, calls } = client({
    ['GET ' + url]: { body: { mode: 'nobody', numbers: [] } },
    ['PUT ' + url]: { body: desired },
  });
  assert.equal((await oya.assistants.whatsAppReplyPolicy('my assistant')).mode, 'nobody');
  assert.deepEqual(await oya.assistants.setWhatsAppReplyPolicy('my assistant', desired), desired);
  assert.deepEqual(calls[1].body, desired);
});
