/**
 * Unit tests for an assistant's API connection: it is only ever read back without its key, an edit
 * to the address drops the key, unsafe or malformed values are refused in plain words, and it goes
 * with its assistant.
 */
import assert from 'node:assert/strict';
import { it, afterEach, mock } from 'node:test';
import { ownDataDir } from '../../../support/data-dir.ts';
import { resolveTo } from '../../../support/https.ts';
ownDataDir();
const { control } = await import('../../../../../src/modules/control/service.ts');
const { create, remove } = await import('../../../../../src/modules/assistants/records.ts');
const { readConnection, saveConnection, deleteConnection } =
  await import('../../../../../src/modules/assistants/program/index.ts');
const project = (await control().project('api-connection-fixture')).id;
const base = { name: 'Shopper', instructions: 'Help members' };
const good = { baseUrl: 'https://api.example.test/v1/', secret: 'k-secret-1', contactHeader: 'x-move-contact' };
afterEach(() => mock.restoreAll());

it('stores the connection and reads it back without the key', async () => {
  resolveTo(['93.184.216.34']);
  const { id } = await create(project, base);
  const saved = await saveConnection(project, id, good);
  const read = await readConnection(project, id);
  assert.deepEqual(read, { baseUrl: 'https://api.example.test/v1', contactHeader: 'x-move-contact', hasSecret: true });
  assert.deepEqual(saved, read);
  assert.ok(!JSON.stringify([saved, read]).includes('k-secret-1'));
});

it('keeps the key for the same address, drops it for a new one, and clears it on request', async () => {
  resolveTo(['93.184.216.34']);
  const { id } = await create(project, base);
  await saveConnection(project, id, good);
  assert.equal((await saveConnection(project, id, { baseUrl: good.baseUrl })).hasSecret, true);
  assert.equal((await saveConnection(project, id, { baseUrl: 'https://other.example.test' })).hasSecret, false);
  await saveConnection(project, id, good);
  assert.equal((await saveConnection(project, id, { ...good, secret: null })).hasSecret, false);
});

it('refuses addresses that are not public https and says why', async () => {
  const { id } = await create(project, base);
  resolveTo(['93.184.216.34']);
  const refused = {
    'http://api.example.test': /must start with https/,
    'https://user:pw@api.example.test': /not a valid address/,
    'https://api.example.test/?q=1': /not a valid address/,
    'not a url': /not a valid address/,
  };
  for (const [baseUrl, why] of Object.entries(refused))
    await assert.rejects(saveConnection(project, id, { baseUrl }), why, baseUrl);
  resolveTo(['10.0.0.8']);
  await assert.rejects(saveConnection(project, id, good), /private or internal address/);
  resolveTo([]);
  await assert.rejects(saveConnection(project, id, good), /could not be found/);
});

it('refuses a contact header Oya sets itself and a key that could add a line to the request', async () => {
  resolveTo(['93.184.216.34']);
  const { id } = await create(project, base);
  for (const contactHeader of ['Authorization', 'host', 'content-type', 'X-Oya-Channel', 'x bad', 42])
    await assert.rejects(
      saveConnection(project, id, { ...good, contactHeader }),
      /Contact header/,
      String(contactHeader),
    );
  for (const secret of ['has space', 'line\nbreak', '', 7])
    await assert.rejects(saveConnection(project, id, { ...good, secret }), /API key/, JSON.stringify(secret));
  assert.equal((await saveConnection(project, id, { ...good, contactHeader: '' })).contactHeader, null);
});

it('is reachable only from its own project and goes with its assistant', async () => {
  resolveTo(['93.184.216.34']);
  const { id } = await create(project, base);
  await saveConnection(project, id, good);
  await assert.rejects(readConnection('another-project', id), /not found/);
  await assert.rejects(saveConnection('another-project', id, good), /not found/);
  await deleteConnection(project, id);
  assert.equal(await readConnection(project, id), null);
  await saveConnection(project, id, good);
  await remove(project, id);
  assert.equal(await control().store.get('assistant_api', id), null);
});
