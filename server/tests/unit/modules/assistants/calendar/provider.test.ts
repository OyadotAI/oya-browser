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

it('executes only the registered read on the sender account and drops unapproved result fields', async (t) => {
  process.env.COMPOSIO_API_KEY = 'fixture';
  const fixtures = [
    [
      'jira',
      'OPS-42',
      'JIRA_GET_ISSUE',
      { issue_id_or_key: 'OPS-42', fields: ['summary', 'status'] },
      { key: 'OPS-42', fields: { summary: 'Fix', status: { name: 'Done' } } },
      'OPS-42 · Fix · Done',
    ],
    [
      'clickup',
      'ab123',
      'CLICKUP_GET_TASK',
      { task_id: 'ab123' },
      { name: 'Plan', status: { status: 'open' } },
      'Plan · open',
    ],
    ['linkedin', '', 'LINKEDIN_GET_MY_INFO', {}, { localizedFirstName: 'Sam', localizedLastName: 'Lee' }, 'Sam Lee'],
    ['facebook', '', 'FACEBOOK_GET_CURRENT_USER', { fields: 'name' }, { name: 'Sam' }, 'Sam'],
    ['gmail', '', 'GMAIL_GET_PROFILE', { user_id: 'me' }, { emailAddress: 'sam@example.test' }, 'sam@example.test'],
    ['slack', '', 'SLACK_TEST_AUTH', {}, { team: 'Work', user: 'Sam' }, 'Work · Sam'],
    [
      'googlesheets',
      'sheet-id',
      'GOOGLESHEETS_GET_SPREADSHEET_INFO',
      { spreadsheet_id: 'sheet-id', fields: 'properties.title,spreadsheetUrl' },
      { properties: { title: 'Activities' } },
      'Activities',
    ],
  ];
  let current;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const b = JSON.parse(init.body);
    assert.equal(b.connected_account_id, 'ca');
    assert.equal(b.user_id, 'sender');
    assert.equal(url, 'https://backend.composio.dev/api/v3.1/tools/execute/' + current[2]);
    assert.deepEqual(b.arguments, current[3]);
    return Response.json({ successful: true, data: { ...current[4], email: 'private', token: 'secret' } });
  });
  for (current of fixtures)
    assert.equal(await composio.next({ user: 'sender', account: 'ca', app: current[0] }, current[1]), current[5]);
});

it('requires positive private account metadata and distinguishes expired grants from forbidden Jira issues', async (t) => {
  Object.assign(process.env, {
    COMPOSIO_API_KEY: 'fixture',
    COMPOSIO_JIRA_AUTH_CONFIG_ID: 'ac',
    OYA_ASSISTANTS_PUBLIC_URL: 'https://test.example',
  });
  const row = { user: 'sender', account: 'ca', app: 'jira' };
  const acct = { id: 'ca', user_id: 'sender', status: 'ACTIVE', toolkit: { slug: 'jira' }, auth_config: { id: 'ac' } };
  let result = acct;
  t.mock.method(globalThis, 'fetch', async () => Response.json(result));
  assert.equal(await composio.active(row), false);
  result = { ...acct, experimental: { account_type: 'PRIVATE' } };
  assert.equal(await composio.active(row), true);
  result = { successful: false, data: { status_code: 401 } };
  assert.equal(await composio.next(row, 'OPS-42'), null);
  result = { successful: false, data: { status_code: 403 } };
  assert.match(await composio.next(row, 'OPS-42'), /Check your access/);
});

it('verifies an omitted sharing mode using the scoped private listing for the exact account', async (t) => {
  Object.assign(process.env, {
    COMPOSIO_API_KEY: 'fixture',
    COMPOSIO_GOOGLEDRIVE_AUTH_CONFIG_ID: 'ac',
    OYA_ASSISTANTS_PUBLIC_URL: 'https://test.example',
  });
  const row = { user: 'sender', account: 'ca', app: 'googledrive' };
  const account = {
    id: 'ca',
    user_id: 'sender',
    status: 'ACTIVE',
    toolkit: { slug: 'googledrive' },
    auth_config: { id: 'ac' },
  };
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/ca')) return Response.json(account);
    const params = new URL(url).searchParams;
    assert.equal(params.get('account_type'), 'PRIVATE');
    assert.equal(params.get('user_ids'), 'sender');
    assert.equal(params.get('toolkit_slugs'), 'googledrive');
    return Response.json({ items: [account] });
  });
  assert.equal(await composio.active(row), true);
});
