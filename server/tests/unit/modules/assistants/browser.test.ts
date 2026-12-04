/** A public read starts a standard Oya Cloud browser under a fresh identity, and always stops it. */
import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, it, mock } from 'node:test';
import { ownDataDir, restoreEnv } from '../../support/data-dir.ts';

ownDataDir('oya-assistant-browser-');
/** The settings a deployment with Oya Cloud has, on a runtime this test owns. */
const CLOUD = {
  OYA_CLOUD_API_KEY: 'cloud-key',
  OYA_CLOUD_SNAPSHOT: 'oya-browser:1',
  OYA_PUBLIC_WS_URL: 'wss://oya.example/ws',
  OYA_CLOUD_RUNTIME: 'fake',
};
const saved = Object.fromEntries(Object.keys(CLOUD).map((name) => [name, process.env[name]]));
Object.assign(process.env, CLOUD);
after(() => Object.entries(saved).forEach(([name, value]) => restoreEnv(name, value)));

const { control } = await import('../../../../src/modules/control/service.ts');
const { WORKERS } = await import('../../../../src/drivers/sandbox/worker.ts');
const { create } = await import('../../../../src/modules/assistants/records.ts');
const { lookup } = await import('../../../../src/modules/assistants/browser.ts');
const { publicPersonaId } = await import('../../../../src/modules/personas/index.ts');
const { container } = await import('../../../../src/app/container.ts');

const key = 'assistant-browser-fixture';
const project = (await control().project(key)).id;
/** A public address that needs no DNS answer. */
const PAGE = 'https://93.184.216.34/timetable';
let fake;
let n = 0;

/** A running turn on a fresh assistant and contact, so hourly counters never carry between tests. */
async function turn() {
  const { id: assistant } = await create(project, { name: 'Test', instructions: 'Be brief' });
  const row = { id: 'turn-' + ++n, project, assistant, identity: 'contact-' + n, state: 'running' };
  await control().store.transact((tx) => tx.put('assistant_turn', row.id, row));
  return row;
}
/** Enough text that a page counts as fully rendered, not a shell still waiting for its timetable. */
const BODY = ' class '.repeat(300);
/** The browser's command route: `pages` are what successive `analyze` calls report, the last one repeating. */
function commands(...pages) {
  const navigated = [];
  const fetched = mock.method(globalThis, 'fetch', async (_url, init) => {
    const { action, params } = JSON.parse(init.body);
    if (action === 'navigate') navigated.push(params.url);
    if (action !== 'analyze') return { ok: true, json: async () => ({ ok: true, data: {} }) };
    const page = pages.length > 1 ? pages.shift() : pages[0];
    const data = { ...page, markdown: page.markdown + BODY };
    return { ok: true, json: async () => ({ ok: true, data }) };
  });
  return Object.assign(fetched, { navigated });
}
beforeEach(() => {
  fake = { id: 'fake', ownAccount: () => false, settings: () => ({}), missing: () => [] };
  fake.create = mock.fn(async () => ({ id: 'fake-1' }));
  WORKERS.fake = fake;
  mock.method(control(), 'session', async () => ({ state: 'ready' }));
  // The licence's cap on open cloud browsers is the billing module's rule, tested there.
  mock.method(container.billing.entitlements, 'admitCloud', async () => {});
});
afterEach(() => {
  mock.restoreAll();
  delete WORKERS.fake;
});

it('reads the page on a standard cloud browser reserved under its own fresh identity, then stops it', async () => {
  const reserve = mock.method(control(), 'reserve');
  const cancel = mock.method(control(), 'cancel');
  commands({ url: PAGE, markdown: 'Yoga 18:30', elements: [] });
  const page = await lookup(key, await turn(), { url: PAGE });
  assert.equal(page.text.includes('Yoga 18:30'), true);
  const asked = reserve.mock.calls[0].arguments[1];
  assert.equal(asked.provider, 'oya-cloud');
  assert.equal(asked.persona, publicPersonaId(asked.id));
  assert.equal(asked.request.governed, undefined);
  const spec = fake.create.mock.calls[0].arguments[1];
  assert.match(JSON.stringify(spec), new RegExp(asked.id));
  assert.equal(cancel.mock.calls[0].arguments[1], asked.id);
});

it('starts no browser and keeps no record when Oya Cloud is not set up', async () => {
  fake.settings = () => null;
  const before = (await control().store.list('assistant_lookup')).length;
  await assert.rejects(lookup(key, await turn(), { url: PAGE }), /Browser unavailable/);
  assert.equal(fake.create.mock.callCount(), 0);
  assert.equal((await control().store.list('assistant_lookup')).length, before);
});

it('stops the browser and clears its record when the page cannot be read', async () => {
  const cancel = mock.method(control(), 'cancel');
  mock.method(globalThis, 'fetch', async () => ({ ok: false, json: async () => ({ ok: false }) }));
  await assert.rejects(lookup(key, await turn(), { url: PAGE }), /could not read/);
  assert.equal(cancel.mock.callCount(), 1);
});

it('refuses a private address before any browser is reserved', async () => {
  await assert.rejects(lookup(key, await turn(), { url: 'https://10.0.0.5/admin' }));
  assert.equal(fake.create.mock.callCount(), 0);
});

/** A turn whose assistant was given one of the project's saved browser profiles. */
async function profiledTurn() {
  const profile = container.personas.create(key, { name: 'Venue logins ' + n });
  return { ...(await turn()), browserProfileId: profile.id };
}

it("opens a builder-listed address on the assistant's own browser profile", async () => {
  const reserve = mock.method(control(), 'reserve');
  commands({ url: PAGE, markdown: 'Members area', elements: [] });
  const profiled = await profiledTurn();
  await lookup(key, profiled, { url: PAGE, signedIn: true });
  assert.equal(reserve.mock.calls[0].arguments[1].persona, profiled.browserProfileId);
});

it('keeps a read the builder did not list on a fresh identity even when the assistant has a profile', async () => {
  const reserve = mock.method(control(), 'reserve');
  commands({ url: PAGE, markdown: 'Public page', elements: [] });
  await lookup(key, await profiledTurn(), { url: PAGE });
  const asked = reserve.mock.calls[0].arguments[1];
  assert.equal(asked.persona, publicPersonaId(asked.id));
});

it('never reads from a browser that enrolled as a different identity than the one reserved', async () => {
  mock.method(control(), 'session', async () => ({ state: 'ready', persona: 'default' }));
  const fetched = commands({ url: PAGE, markdown: 'Owner inbox', elements: [] });
  await assert.rejects(lookup(key, await profiledTurn(), { url: PAGE, signedIn: true }), /identity changed/);
  assert.equal(fetched.mock.callCount(), 0);
});

it('offers no tokenised link from a page that was read signed in', async () => {
  const elements = [
    { href: 'https://93.184.216.34/export?token=secret', text: 'Export' },
    { href: 'https://93.184.216.34/classes', text: 'Classes' },
  ];
  commands({ url: PAGE, markdown: 'Members area', elements });
  const page = await lookup(key, await profiledTurn(), { url: PAGE, signedIn: true });
  assert.deepEqual(
    page.links.map((link) => link.url),
    ['https://93.184.216.34/classes'],
  );
});

it('waits for a page that is still filling in, so a timetable that arrives late is read', async () => {
  commands(
    { url: PAGE, markdown: 'TIMETABLE', elements: [] },
    { url: PAGE, markdown: 'TIMETABLE 18:00 Vinyasa, 10 spots', elements: [] },
  );
  const page = await lookup(key, await turn(), { url: PAGE });
  assert.match(page.text, /18:00 Vinyasa/);
});

it('opens the one link the caller picks in the same browser', async () => {
  const timetable = 'https://93.184.216.34/classes';
  const fetched = commands({ url: PAGE, markdown: 'Home', elements: [{ href: timetable, text: 'Classes' }] });
  const page = await lookup(key, await turn(), { url: PAGE }, async (first) => first.links[0].url);
  assert.deepEqual(fetched.navigated, [PAGE, timetable]);
  assert.equal(fake.create.mock.callCount(), 1);
  assert.match(page.text, /Home/);
});

it('never follows a link from a page read on the signed-in profile', async () => {
  const fetched = commands({
    url: PAGE,
    markdown: 'Members',
    elements: [{ href: PAGE + '/account', text: 'Account' }],
  });
  await lookup(key, await profiledTurn(), { url: PAGE, signedIn: true }, async (first) => first.links[0].url);
  assert.deepEqual(fetched.navigated, [PAGE]);
});
