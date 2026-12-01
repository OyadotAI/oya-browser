/** Verify provider-side search, private toolkit exclusion, and the actionable boundary. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { actionableCatalog, catalog } from '../../../../src/modules/assistants/catalog.ts';
it('forwards opaque pagination and returns native app names without private provider data', async () => {
  const request = async (url, options) => {
    const params = new URL(url).searchParams;
    assert.equal(params.get('cursor'), 'next+/=');
    assert.equal(params.get('type'), 'native');
    assert.equal(params.get('search'), 'mail');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['x-api-key'], 'fixture');
    return Response.json({
      items: [
        { name: 'Gmail', slug: 'gmail', private: 'fixture' },
        { name: 'Project app', slug: 'private', type: 'custom' },
      ],
      next_cursor: 'another',
    });
  };
  assert.deepEqual(await catalog({ search: 'mail', cursor: 'next+/=' }, request, 'fixture'), {
    apps: [{ name: 'Gmail', slug: 'gmail', action: 'Read my mailbox address' }],
    nextCursor: 'another',
  });
});
it('reports missing credentials, oversized queries and provider failure explicitly', async () => {
  await assert.rejects(catalog({}, fetch, ''), /Composio API key/);
  await assert.rejects(catalog({ search: 'x'.repeat(300) }, fetch, 'fixture'), /Invalid catalog filter/);
  await assert.rejects(
    catalog({}, async () => new Response('', { status: 503 }), 'fixture'),
    /load apps/,
  );
});

it('searches actionable connections before pagination without provider credentials', () => {
  const calendar = { slug: 'googlecalendar', name: 'Google Calendar', action: 'Read next event', configured: false };
  assert.deepEqual(
    actionableCatalog({}).apps.map((app) => app.slug),
    [
      'googledrive',
      'jira',
      'clickup',
      'linkedin',
      'facebook',
      'gmail',
      'slack',
      'googlesheets',
      'googlecalendar',
      'hackernews',
    ],
  );
  for (const search of ['Google Cal', 'next event'])
    assert.deepEqual(actionableCatalog({ search }), { apps: [calendar], nextCursor: null });
  assert.deepEqual(actionableCatalog({ search: 'not-supported' }), { apps: [], nextCursor: null });
});
