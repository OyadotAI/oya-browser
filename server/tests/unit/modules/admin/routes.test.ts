/**
 * Unit tests for the admin routes: every one is behind sign-in and the admin
 * check, and each hands its request to the service.
 */
import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { ownDataDir } from '../../support/data-dir.ts';
import { FakeResponse } from '../../support/auth.ts';

ownDataDir('oya-admin-routes-');
const { router } = await import('../../../../src/modules/admin/routes.ts');
const { adminOnly } = await import('../../../../src/modules/admin/access.ts');
const { userAuthMiddleware } = await import('../../../../src/modules/auth/service.ts');
const license = await import('../../../../src/platform/license/index.ts');
const { recent } = await import('../../../../src/platform/audit.ts');

/** Each route's path, method and handlers. */
const routes = router.stack.filter((l: any) => l.route).map((l: any) => l.route);

/** Calls a route's last handler, past its guards. */
async function call(method: string, path: string, req: any) {
  const route = routes.find((r) => r.path === path && r.methods[method]);
  const res = new FakeResponse();
  await route.stack
    .at(-1)
    .handle({ user: { id: 'admin-1', email: 'mk@getoya.ai' }, body: {}, query: {}, params: {}, ...req }, res);
  return res;
}

describe('admin routes', () => {
  afterEach(() => {
    license.setModuleForTests(null);
    delete process.env.OYA_LICENSE_SIGNING_KEY;
  });

  it('puts every route behind sign-in and the admin check', () => {
    assert.ok(routes.length >= 5);
    for (const r of routes) {
      const handlers = r.stack.map((s) => s.handle);
      assert.equal(handlers[0], userAuthMiddleware, r.path);
      assert.equal(handlers[1], adminOnly, r.path);
    }
  });

  it('answers the overview and the license list', async () => {
    assert.ok((await call('get', '/admin/overview', { query: { version: '2' } })).body.accounts);
    assert.deepEqual((await call('get', '/admin/licenses', {})).body, { licenses: [] });
  });

  it('issues a license with 201, naming the admin who did', async () => {
    license.setModuleForTests({
      start() {},
      admit: () => ({ ok: true, message: '' }),
      mint: () => ({
        license: { id: 'L9', licensee: 'A', maxConcurrent: 9, expiresAt: '2030-01-01T00:00:00.000Z' },
        token: 'K',
      }),
    });
    process.env.OYA_LICENSE_SIGNING_KEY = 'k';
    const res = await call('post', '/admin/licenses', { body: { licensee: 'A' } });
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.key, 'K');
    assert.equal((await call('post', '/admin/licenses/:id/revoke', { params: { id: 'L9' } })).body.id, 'L9');
    for (const action of ['admin.license.issue', 'admin.license.revoke'])
      assert.deepEqual(
        recent({ action }).map((r) => [r.actor_user, r.target_id]),
        [['admin-1', 'L9']],
      );
  });

  it('looks up a person by the email asked for, auditing the lookup even when nobody is found', async () => {
    await assert.rejects(call('get', '/admin/users', { query: { email: 'Nobody@example.com' } }), { status: 404 });
    const [row] = recent({ action: 'admin.user.lookup' });
    assert.deepEqual([row.actor_user, row.target_id], ['admin-1', 'nobody@example.com']);
  });
});

it('records the admin and adjustment details for both guarded billing mutations', async () => {
  const { getConnection } = await import('../../../../src/platform/storage/index.ts');
  await getConnection().upsert('profiles', [{ id: 'billing-target', email: 'billing@example.com' }]);
  const params = { id: 'billing-target' };
  await call('put', '/admin/users/:id/plan', { params, body: { plan: 'developer', reason: 'Trial' } });
  await call('post', '/admin/users/:id/grants', {
    params,
    body: { requestId: 'acb151d7-e322-4d11-bc22-2d5156a729a0', hours: 2, reason: 'Support' },
  });
  for (const action of ['admin.billing.plan', 'admin.billing.grant']) {
    const [entry] = recent({ action });
    assert.equal(entry.actor_user, 'admin-1');
    assert.equal(entry.target_id, 'billing-target');
    assert.ok(entry.meta.reason);
  }
});

it('requires the corrected private overview version instead of serving misleading legacy money fields', async () => {
  await assert.rejects(call('get', '/admin/overview', {}), { status: 409, code: 'admin_reload_required' });
});

it('serves finance independently behind the same staff guards', async () => {
  const response = await call('get', '/admin/revenue', {});
  assert.equal(response.body.mrr.state, 'not_configured');
  assert.equal(response.body.mrr.values, null);
});

describe('admin project transfer route', async () => {
  const { transferRoutes } = await import('../../../../src/modules/admin/routes.ts');
  const { registerApiKey } = await import('../../../../src/modules/auth/api-keys.ts');
  const { generateKey } = await import('../../../../src/modules/auth/keys.ts');
  const { projectId, control } = await import('../../../../src/modules/control/service.ts');
  const { getConnection } = await import('../../../../src/platform/storage/index.ts');
  const changed: string[] = [];
  const [route] = transferRoutes(async (id) => void changed.push(id)).stack.map((l: any) => l.route);

  /** Calls the route's handler as admin-1, past its guards. */
  async function post(id: string, body: object) {
    const res = new FakeResponse();
    await route.stack.at(-1).handle({ user: { id: 'admin-1' }, params: { id }, body, query: {}, headers: {} }, res);
    return res;
  }

  it('sits behind sign-in and the admin check, so "Login as" (a customer session) is refused', () => {
    const handlers = route.stack.map((s) => s.handle);
    assert.deepEqual(
      [route.path, handlers[0], handlers[1]],
      ['/admin/projects/:id/transfer', userAuthMiddleware, adminOnly],
    );
  });

  it('needs a reason and both accounts, and a recipient who has an account', async () => {
    await assert.rejects(post('prj_x', { fromUserId: 'a', toUserId: 'b', reason: ' ' }), { status: 400 });
    await assert.rejects(post('prj_x', { fromUserId: 'a', toUserId: 'b', reason: 'x'.repeat(501) }), { status: 400 });
    await assert.rejects(post('prj_x', { toUserId: 'b', reason: 'why' }), { status: 400 });
    await assert.rejects(post('prj_x', { fromUserId: 'a', toUserId: 'nobody', reason: 'why' }), { status: 404 });
    const { getConnection } = await import('../../../../src/platform/storage/index.ts');
    const malformed = mock.method(getConnection(), 'select', async () => {
      throw Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' });
    });
    await assert.rejects(post('prj_x', { fromUserId: 'a', toUserId: 'nope', reason: 'why' }), { status: 404 });
    malformed.mock.restore();
    await assert.rejects(post('prj_x', { fromUserId: 'a', toUserId: 'admin-1', reason: 'mine' }), {
      code: 'transfer_to_admin',
    });
    const refused = recent({ action: 'admin.project.transfer' }).filter((r) => r.outcome === 'refused');
    assert.ok(refused.length >= 1, 'refused attempts are audited');
  });

  it('moves the project and audits who did it, from whom, to whom and why', async () => {
    await getConnection().upsert('profiles', [
      { id: 'owner-t', email: 'owner@example.com' },
      { id: 'new-t', email: 'new@example.com' },
    ]);
    const key = generateKey();
    await registerApiKey(key, 'owner-t', 'Support case');
    const body = { fromUserId: 'owner-t', toUserId: 'new-t', reason: 'Owner left, ticket 12' };
    const res = await post(projectId(key), body);
    assert.deepEqual(res.body, { project: projectId(key), name: 'Support case' });
    assert.equal((await control().store.get('project', projectId(key))).ownerUser, 'new-t');
    assert.deepEqual(changed, [projectId(key)]);
    const [row] = recent({ action: 'admin.project.transfer' });
    assert.deepEqual(
      [row.actor_user, row.target_id, row.meta],
      ['admin-1', projectId(key), { from: 'owner-t', to: 'new-t', reason: body.reason }],
    );
  });
});
