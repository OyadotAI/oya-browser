/** Check ownership, legacy updates and signed-out device settings at the browser identity boundary. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ownDataDir } from '../../support/data-dir.ts';
ownDataDir();
const { container } = await import('../../../../src/app/container.ts');
const { transientPersona, publicPersonaId } = await import('../../../../src/modules/personas/index.ts');
const { profileSettings, profiles } = await import('../../../../src/modules/assistants/profiles.ts');
const { welcomeMessage, identityFor } = await import('../../../../src/modules/browsers/connection/identity.ts');
const { change, create } = await import('../../../../src/modules/assistants/records.ts');
const { control } = await import('../../../../src/modules/control/service.ts');
it('enrolls two fresh identities with the selected device settings and empty storage', async () => {
  const key = 'profile-fixture';
  const prefs = { platform: 'Win32', locale: 'en-GB', timezone: 'Europe/London' };
  const source = container.personas.create(key, { prefs, name: 'UK', proxy: { host: 'private.test', port: 1000 } });
  const settings = await profileSettings(key, source.id);
  assert.deepEqual(settings, prefs);
  assert.deepEqual(
    (await profiles(key)).find((p) => p.id === source.id),
    { name: 'UK', id: source.id, ...prefs },
  );
  for (const session of ['one', 'two']) {
    const transient = transientPersona(publicPersonaId(session), 'fixture', settings);
    const { fingerprint } = identityFor(key, transient, 'cloud');
    await control().adopt(key, {
      id: session,
      provider: 'cloud',
      persona: transient.id,
      maxConcurrent: 10,
      personaLimit: 2,
    });
    const greeting = await welcomeMessage(key, session, transient, fingerprint);
    assert.equal(greeting.persona.id, publicPersonaId(session));
    assert.deepEqual(greeting.cookies, []);
    assert.deepEqual(greeting.origins, {});
    assert.equal(fingerprint.proxy, null);
    assert.equal(fingerprint.navigator.platform, prefs.platform);
    assert.equal(fingerprint.locale, prefs.locale);
    assert.equal(fingerprint.timezone, prefs.timezone);
  }
  const project = (await control().project(key)).id;
  const base = { name: 'UK assistant', instructions: 'Help' };
  const assistant = await create(project, { ...base, browserProfileId: source.id });
  assert.equal((await change(project, assistant.id, base)).browserProfileId, source.id);
  await assert.rejects(profileSettings('other', source.id), /unavailable/);
  container.personas.remove(key, source.id);
  await assert.rejects(profileSettings(key, source.id), /unavailable/);
});

it('opening the picker does not preempt the first desktop platform', async () => {
  const key = 'new-desktop';
  assert.deepEqual(await profiles(key), []);
  assert.equal(container.personas.defaultFor(key, { platform: 'MacIntel' }).prefs.platform, 'MacIntel');
});
