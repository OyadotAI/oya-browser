/** Verify the exact Composio request shape without sending an account secret or calendar data to the network. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { composio } from '../../../../../src/modules/assistants/calendar/provider.ts';
it('binds reads to one account and requests only a title, start and time zone via the fixed Calendar endpoint', async (t) => {
  Object.assign(process.env, {
    COMPOSIO_API_KEY: 'fixture-key',
    COMPOSIO_GOOGLECALENDAR_AUTH_CONFIG_ID: 'auth',
    OYA_ASSISTANTS_PUBLIC_URL: 'https://fixture.test',
  });
  const row = { account: 'ca_test', user: 'opaque' };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://backend.composio.dev/api/v3.1/tools/execute/proxy');
    assert.equal(init.redirect, 'error');
    const b = JSON.parse(init.body);
    assert.equal(b.connected_account_id, row.account);
    assert.equal(b.user_id, row.user);
    assert.equal(b.method, 'GET');
    assert.equal(b.endpoint, 'https://www.googleapis.com/calendar/v3/calendars/primary/events');
    assert.ok(b.parameters.some((p) => p.name === 'fields' && p.value === 'timeZone,items(summary,start)'));
    return Response.json({ status: 200, data: { items: [{ summary: 'Trip', start: { date: '2030-05-05' } }] } });
  });
  assert.equal(await composio.next(row), 'Trip · 2030-05-05 (all day)');
});
it('refuses an active account belonging to another sender or auth config', async (t) => {
  Object.assign(process.env, {
    COMPOSIO_API_KEY: 'fixture-key',
    COMPOSIO_GOOGLECALENDAR_AUTH_CONFIG_ID: 'expected',
    OYA_ASSISTANTS_PUBLIC_URL: 'https://fixture.test',
  });
  const meta = {
    id: 'ca',
    user_id: 'other',
    status: 'ACTIVE',
    toolkit: { slug: 'googlecalendar' },
    auth_config: { id: 'expected' },
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json(meta));
  assert.equal(await composio.active({ user: 'me', account: 'ca' }), false);
  meta.user_id = 'me';
  meta.auth_config.id = 'other';
  assert.equal(await composio.active({ user: 'me', account: 'ca' }), false);
});

it('distinguishes expired upstream calendar credentials from a temporary provider outage', async (t) => {
  process.env.COMPOSIO_API_KEY = 'fixture';
  let status = 401;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status, data: {} }));
  assert.equal(await composio.next({ user: 'me', account: 'fixture' }), null);
  status = 503;
  await assert.rejects(composio.next({ user: 'me', account: 'fixture' }));
});
