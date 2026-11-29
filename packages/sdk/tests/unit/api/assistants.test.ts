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
