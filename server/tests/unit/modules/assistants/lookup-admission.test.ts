/** Assistant replies cannot start more governed browsers than their contact and project hourly ceilings allow. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ownDataDir } from '../../support/data-dir.ts';
ownDataDir();
const { admitLookup } = await import('../../../../src/modules/assistants/lookup-admission.ts');
const { control } = await import('../../../../src/modules/control/service.ts');
const { CONTACT_LOOKUPS_PER_HOUR, PROJECT_LOOKUPS_PER_HOUR, LOOKUP_WINDOW_MS } =
  await import('../../../../src/modules/assistants/constants.ts');
/** Start `n` lookups for one contact at a fixed time. */
async function start(turn, n, now) {
  for (let i = 0; i < n; i++) await admitLookup(control().store, turn, now);
}
it('refuses a contact once it has started its hourly browsers', async () => {
  const turn = { project: 'p-contact', identity: 'contact-a' };
  await start(turn, CONTACT_LOOKUPS_PER_HOUR, 1000);
  await assert.rejects(admitLookup(control().store, turn, 1000), /browsing limit/);
  await admitLookup(control().store, { ...turn, identity: 'contact-b' }, 1000);
});
it('allows the contact again once the hour has passed', async () => {
  const turn = { project: 'p-window', identity: 'contact-w' };
  await start(turn, CONTACT_LOOKUPS_PER_HOUR, 1000);
  await admitLookup(control().store, turn, 1000 + LOOKUP_WINDOW_MS);
});
it('refuses every contact once the project has used its hourly browsers', async () => {
  const contacts = Math.ceil(PROJECT_LOOKUPS_PER_HOUR / CONTACT_LOOKUPS_PER_HOUR);
  for (let c = 0; c < contacts; c++) {
    const left = PROJECT_LOOKUPS_PER_HOUR - c * CONTACT_LOOKUPS_PER_HOUR;
    await start({ project: 'p-project', identity: 'c' + c }, Math.min(left, CONTACT_LOOKUPS_PER_HOUR), 1000);
  }
  await assert.rejects(
    admitLookup(control().store, { project: 'p-project', identity: 'fresh' }, 1000),
    /browsing limit/,
  );
});
