/** Display every provider while allowing only models the configured project can actually pin. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ownDataDir } from '../../support/data-dir.ts';
ownDataDir();
const { choices, validatePin } = await import('../../../../src/modules/assistants/choices.ts');
const { set } = await import('../../../../src/modules/config/service.ts');
const key = 'catalog-fixture';
await set(key, { llm_provider: 'gemini', openai_api_key: 'google-fixture' });
it('shows the full Google text catalog and other providers with setup reasons', () => {
  const catalog = choices(key);
  const google = catalog.providers.find((p) => p.id === 'gemini');
  const vertex = catalog.providers.find((p) => p.id === 'vertex');
  assert.ok(google.models.some((m) => m.id === 'gemini-4-carbon' && !m.reason));
  assert.ok(!vertex.models.some((m) => m.id === 'gemini-4-carbon'));
  assert.equal(catalog.providers.length, 6);
  const other = catalog.providers.find((p) => p.id === 'openai').models[0];
  assert.equal(other.reason, 'Requires provider setup');
  assert.throws(() => validatePin(key, { provider: 'openai', model: other.id }), /unavailable/);
});
it('keeps a forbidden provider visible while refusing its pin', () => {
  const settings = { llm: { allow: ['openai'] } };
  const catalog = choices(key, settings);
  assert.deepEqual(catalog.models, []);
  assert.equal(catalog.providers.find((p) => p.id === 'gemini').models[0].reason, 'Restricted by project policy');
  assert.throws(() => validatePin(key, { provider: 'gemini', model: 'gemini-4-carbon' }, settings), /unavailable/);
});
it('uses the newly configured provider and invalidates the old pin on a project switch', async () => {
  const next = 'changed-project';
  await set(next, { llm_provider: 'openai', openai_api_key: 'openai-fixture' });
  const pin = { provider: 'openai', model: 'gpt-4o-mini' };
  assert.deepEqual(validatePin(next, pin), pin);
  assert.throws(() => validatePin(next, { provider: 'gemini', model: 'gemini-4-carbon' }), /unavailable/);
});
