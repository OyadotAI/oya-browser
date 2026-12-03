/**
 * Unit tests for handing a project to another account
 * (src/modules/control/http/project-transfer.ts): only the owner offers it, a
 * connected desktop blocks it, a code works once, and accepting moves the owner,
 * the stored key and the members, revokes what acted as the old roles, keeps the
 * managed browsers' credentials, and is finished by maintenance after a crash.
 */
import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { ownDataDir } from '../../../support/data-dir.ts';

ownDataDir('oya-project-transfer-');
const { control, projectId } = await import('../../../../../src/modules/control/service.ts');
const transfer = await import('../../../../../src/modules/control/http/project-transfer.ts');
const { listProjects } = await import('../../../../../src/modules/control/http/projects.ts');
const { publicProject } = await import('../../../../../src/modules/control/service/projects.ts');
const { issue } = await import('../../../../../src/modules/control/service/credentials.ts');
const { registerApiKey } = await import('../../../../../src/modules/auth/api-keys.ts');
const { generateKey } = await import('../../../../../src/modules/auth/keys.ts');
const { projectKeyOwner } = await import('../../../../../src/modules/auth/repository.ts');
const { getConnection } = await import('../../../../../src/platform/storage/index.ts');
const { putRow, patchRow } = await import('../../../support/control.ts');
const { settle } = await import('../../../../../src/modules/control/http/transfer-settle.ts');
const { recent } = await import('../../../../../src/platform/audit.ts');

/** Deps with no plans, no connected accounts, and owner changes recorded. */
function deps(plans: Record<string, string> = {}) {
  const changed: string[] = [];
  const d = {
    planOf: async (userId: string) => (Object.keys(plans).length ? (plans[userId] ?? 'free') : null),
    connected: () => ['OpenAI'],
    ownerChanged: async (id: string) => void changed.push(id),
  };
  return { d, changed };
}

let n = 0,
  key: string,
  id: string,
  from: string,
  to: string;
beforeEach(async () => {
  [from, to] = [`from-${n}`, `to-${n++}`];
  key = generateKey();
  id = projectId(key);
  const profile = (u: string) => ({ id: u, email: `${u}@example.com`, created_at: '2026-01-01' });
  await getConnection().upsert('profiles', [profile(from), profile(to)]);
  await registerApiKey(key, from, 'Acme');
});
afterEach(() => mock.timers.reset());

/** A session on the project in `state`, from `provider`. */
const session = (sid: string, provider: string, state = 'ready', managed = false) =>
  putRow(control(), 'session', sid, { id: sid, project: id, provider, state, managed, createdAt: Date.now() });

/** The project's stored row. */
const project = () => control().store.get('project', id);

describe('offering a project', () => {
  it('gives the owner a one-time transfer code, and shows it pending only to the owner', async () => {
    const offer = await transfer.offerTransfer(deps().d, from, id);
    assert.match(offer.code, /^xfer_/);
    assert.deepEqual(offer.connected, ['OpenAI']);
    const [mine] = await listProjects(from);
    assert.deepEqual(mine.pendingTransfer, { expiresAt: offer.expiresAt });
    assert.equal('pendingTransfer' in publicProject(await project()), false, 'members never see it');
  });

  it('answers 404 to anyone but the owner', async () => {
    await assert.rejects(transfer.offerTransfer(deps().d, to, id), { status: 404 });
  });

  it('is refused while an app on someone’s own machine is connected, but not a stopped one or a managed one', async () => {
    await session('s-gone', 'oya-desktop', 'disconnected');
    await session('s-fleet', 'oya-selfhosted', 'ready', true);
    await transfer.offerTransfer(deps().d, from, id);
    for (const provider of ['oya-desktop', 'oya-selfhosted']) {
      await session(`s-${provider}`, provider);
      await assert.rejects(transfer.offerTransfer(deps().d, from, id), { status: 409, code: 'desktop_connected' });
      await patchRow(control(), 'session', `s-${provider}`, { state: 'stopped' });
    }
  });
});

describe('redeeming a code', () => {
  it('refuses a code that is not a transfer code, was replaced, cancelled or expired', async () => {
    const invalid = { status: 404, code: 'invalid_transfer' };
    await assert.rejects(transfer.previewTransfer(deps().d, to, 'not-a-transfer'), invalid);
    const first = await transfer.offerTransfer(deps().d, from, id);
    const second = await transfer.offerTransfer(deps().d, from, id);
    await assert.rejects(transfer.previewTransfer(deps().d, to, first.code), invalid);
    await transfer.cancelTransfer(from, id);
    await assert.rejects(transfer.previewTransfer(deps().d, to, second.code), invalid);
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const third = await transfer.offerTransfer(deps().d, from, id);
    mock.timers.tick(third.expiresAt - Date.now() + 1);
    await assert.rejects(transfer.acceptTransfer(deps().d, to, third.code), invalid);
  });

  it('takes a code with spaces around it, and stops one at the instant it expires', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { code, expiresAt } = await transfer.offerTransfer(deps().d, from, id);
    assert.equal((await transfer.previewTransfer(deps().d, to, ` ${code} `)).project, id);
    mock.timers.tick(expiresAt - Date.now());
    await assert.rejects(transfer.acceptTransfer(deps().d, to, code), { code: 'invalid_transfer' });
  });

  it('refuses the owner’s own code, at preview and at accept', async () => {
    const { code } = await transfer.offerTransfer(deps().d, from, id);
    const self = { status: 400, code: 'transfer_to_self' };
    await assert.rejects(transfer.previewTransfer(deps().d, from, code), self);
    await assert.rejects(transfer.acceptTransfer(deps().d, from, code), self);
  });

  it('previews whose project it is, what comes with it, and whether a plan is needed', async () => {
    const { code, expiresAt } = await transfer.offerTransfer(deps().d, from, id);
    const preview = await transfer.previewTransfer(deps({ [from]: 'developer' }).d, to, code);
    assert.deepEqual(preview, {
      project: id,
      projectName: 'Acme',
      fromEmail: `${from}@example.com`,
      connected: ['OpenAI'],
      expiresAt,
      planRequired: true,
    });
  });

  it('refuses a paid project onto a free plan, and leaves the code working', async () => {
    const { code } = await transfer.offerTransfer(deps().d, from, id);
    const paid = deps({ [from]: 'developer' }).d;
    await assert.rejects(transfer.acceptTransfer(paid, to, code), { status: 409, code: 'plan_mismatch' });
    assert.equal((await transfer.previewTransfer(deps().d, to, code)).project, id);
  });

  it('refuses when the project’s key was revoked meanwhile, since billing would follow no one', async () => {
    const { code } = await transfer.offerTransfer(deps().d, from, id);
    await getConnection().delete('api_keys', { project: id });
    await assert.rejects(transfer.acceptTransfer(deps().d, to, code), { status: 404 });
  });
});

describe('accepting', () => {
  it('moves the owner and the stored key, keeps the old owner as an administrator, and tells the caches', async () => {
    const { code } = await transfer.offerTransfer(deps().d, from, id);
    const { d, changed } = deps();
    assert.deepEqual(await transfer.acceptTransfer(d, to, code), { project: id, name: 'Acme' });
    const p = await project();
    assert.deepEqual([p.ownerUser, p.transferPending, p.pendingTransfer], [to, undefined, undefined]);
    assert.equal(await projectKeyOwner(id), to);
    assert.deepEqual(changed, [id]);
    const theirs = (await listProjects(from)).find((e) => e.id === id);
    assert.deepEqual(theirs, {
      id,
      name: 'Acme',
      role: 'administrator',
      owner: false,
      transferredTo: `${to}@example.com`,
    });
    assert.equal((await control().events(key)).at(-1).type, 'project.transferred');
  });

  it('revokes the recipient’s member credentials, connectors and share links, and keeps the rest', async () => {
    await putRow(control(), 'membership', `${id}:${to}`, {
      id: `${id}:${to}`,
      project: id,
      userId: to,
      role: 'viewer',
    });
    await putRow(control(), 'membership', `${id}:m`, { id: `${id}:m`, project: id, userId: 'm', role: 'operator' });
    const grant = (g) => issue(control().store, key, { label: 'x', expiresAt: null, memberUser: null, ...g });
    const made = {
      recipient: await grant({ role: 'viewer', memberUser: to }),
      member: await grant({ role: 'operator', memberUser: 'm' }),
      connector: await grant({ role: 'administrator', connector: true }),
      share: await grant({ role: 'viewer', sessionId: 's-1' }),
      browser: await grant({ role: 'browser', sessionId: 's-2' }),
      service: await grant({ role: 'operator' }),
    };
    const { code } = await transfer.offerTransfer(deps().d, from, id);
    await transfer.acceptTransfer(deps().d, to, code);
    const rows = await control().store.list('credential', { project: id });
    const revoked = Object.fromEntries(
      Object.entries(made).map(([name, c]) => [name, !!rows.find((r) => r.id === c.id).revokedAt]),
    );
    const expected = { recipient: true, member: false, connector: true, share: true, browser: false, service: false };
    assert.deepEqual(revoked, expected);
    assert.equal(await control().store.get('membership', `${id}:${to}`), null, 'the owner is not also a member');
  });

  it('lets exactly one of two accepts win', async () => {
    const { code } = await transfer.offerTransfer(deps().d, from, id);
    await getConnection().upsert('profiles', [{ id: 'rival', email: 'rival@example.com', created_at: '2026-01-01' }]);
    const results = await Promise.allSettled([
      transfer.acceptTransfer(deps().d, to, code),
      transfer.acceptTransfer(deps().d, 'rival', code),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  });

  it('is refused when an app on someone’s own machine connected after the offer', async () => {
    const { code } = await transfer.offerTransfer(deps().d, from, id);
    await session('s-late', 'oya-desktop');
    await assert.rejects(transfer.acceptTransfer(deps().d, to, code), { status: 409, code: 'desktop_connected' });
  });
});

describe('repairTransfers', () => {
  it('finishes a transfer a crash left half done, and clears the marker only for the owner it names', async () => {
    await patchRow(control(), 'project', id, { ownerUser: to, transferPending: { to } });
    await transfer.repairTransfers([await project()]);
    assert.equal(await projectKeyOwner(id), to);
    assert.equal((await project()).transferPending, undefined);
  });

  it('clears the marker once, with a warning, when no stored key is left to move', async () => {
    await patchRow(control(), 'project', id, { ownerUser: to, transferPending: { to } });
    await getConnection().delete('api_keys', { project: id });
    const warned = mock.method(console, 'warn', () => {});
    await transfer.repairTransfers([await project()]);
    assert.equal((await project()).transferPending, undefined);
    assert.equal(warned.mock.callCount(), 1);
  });

  it('leaves a deleted project to erasure', async () => {
    await patchRow(control(), 'project', id, { ownerUser: to, transferPending: { to }, deletedAt: Date.now() });
    await transfer.repairTransfers([await project()]);
    assert.equal(await projectKeyOwner(id), from);
  });

  it('keeps going, marker and all, when the key cannot be moved', async () => {
    await patchRow(control(), 'project', id, { ownerUser: to, transferPending: { to } });
    const update = mock.method(getConnection(), 'update', async () => {
      throw new Error('down');
    });
    mock.method(console, 'error', () => {});
    await transfer.repairTransfers([await project()]);
    update.mock.restore();
    mock.restoreAll();
    assert.deepEqual((await project()).transferPending, { to });
  });
});

describe('settling after a race', () => {
  it('a settle overtaken by a newer owner leaves a marker for that owner, and repair finishes it', async () => {
    await patchRow(control(), 'project', id, { ownerUser: 'third' });
    await settle(id, { id: 'stale', to, from, by: 'owner' });
    assert.equal(await projectKeyOwner(id), to, 'the late settle moved the key to who it knew');
    assert.equal((await project()).transferPending.to, 'third');
    await transfer.repairTransfers([await project()]);
    assert.equal(await projectKeyOwner(id), 'third');
    assert.equal((await project()).transferPending, undefined);
  });

  it('a late settle never clears a newer transfer’s marker to the same owner', async () => {
    await patchRow(control(), 'project', id, { ownerUser: to, transferPending: { id: 'newer', to } });
    assert.equal(await settle(id, { id: 'older', to }), false);
    assert.equal((await project()).transferPending.id, 'newer');
  });

  it('repair skips a project whose marker cleared since it was listed', async () => {
    await patchRow(control(), 'project', id, { ownerUser: to, transferPending: { id: 'm', to } });
    const listed = await project();
    await patchRow(control(), 'project', id, { transferPending: undefined });
    const { d, changed } = deps();
    await transfer.repairTransfers([listed], d.ownerChanged);
    assert.equal(await projectKeyOwner(id), from);
    assert.deepEqual(changed, []);
  });

  it('repair broadcasts the owner change and audits project.transfer.repaired, not project.transfer', async () => {
    const before = recent({ action: 'project.transfer' }).length;
    await patchRow(control(), 'project', id, { ownerUser: to, transferPending: { id: 'm', to, from, by: 'admin-1' } });
    const { d, changed } = deps();
    await transfer.repairTransfers([await project()], d.ownerChanged);
    assert.deepEqual(changed, [id]);
    const [row] = recent({ action: 'project.transfer.repaired' }).filter((r) => r.target_id === id);
    assert.deepEqual(row.meta, { from, to, by: 'admin-1' });
    assert.equal(recent({ action: 'project.transfer' }).length, before);
  });

  it('two replicas repairing the same project audit the repair once', async () => {
    await patchRow(control(), 'project', id, { ownerUser: to, transferPending: { id: 'm', to, from, by: 'owner' } });
    const listed = [await project()];
    await Promise.all([transfer.repairTransfers(listed), transfer.repairTransfers(listed)]);
    assert.equal(recent({ action: 'project.transfer.repaired' }).filter((r) => r.target_id === id).length, 1);
    assert.equal(await projectKeyOwner(id), to);
  });

  it('a repair that fails is logged and does not stop the next one, or maintenance', async () => {
    await patchRow(control(), 'project', id, { ownerUser: to, transferPending: { id: 'm', to } });
    const real = control().store.get.bind(control().store);
    const get = mock.method(control().store, 'get', async (kind: string, key: string) => {
      if (key === 'prj_broken') throw new Error('down');
      return real(kind, key);
    });
    const logged = mock.method(console, 'error', () => {});
    await transfer.repairTransfers([{ id: 'prj_broken', transferPending: {} }, await project()]);
    get.mock.restore();
    logged.mock.restore();
    assert.equal(logged.mock.callCount(), 1);
    assert.equal(await projectKeyOwner(id), to);
  });

  it('a transfer is audited once, when it commits', async () => {
    const { code } = await transfer.offerTransfer(deps().d, from, id);
    await transfer.acceptTransfer(deps().d, to, code);
    const rows = recent({ action: 'project.transfer' }).filter((r) => r.target_id === id);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].meta, { from, to });
  });
});

describe('forceTransfer (an admin moving a project)', () => {
  /** An admin's move of the project from `from` to `to`. */
  const move = (owner = from, recipient = to) => ({
    id,
    from: owner,
    to: { id: recipient, email: `${recipient}@example.test` },
    actor: 'admin-1',
  });

  it('moves it with no code, cancels a pending one, and keeps the old owner as an administrator', async () => {
    const { code } = await transfer.offerTransfer(deps().d, from, id);
    const { d, changed } = deps();
    assert.deepEqual(await transfer.forceTransfer(d.ownerChanged, move()), { project: id, name: 'Acme' });
    assert.equal((await project()).ownerUser, to);
    assert.equal(await projectKeyOwner(id), to);
    assert.deepEqual(changed, [id]);
    assert.equal((await control().store.get('membership', `${id}:${from}`)).role, 'administrator');
    assert.equal((await control().events(key)).at(-1).detail.by, 'oya_admin', 'the project log says an admin moved it');
    await assert.rejects(transfer.previewTransfer(deps().d, 'someone', code), { code: 'invalid_transfer' });
  });

  it('refuses the owner as recipient, a stale owner, a missing key, and a connected desktop', async () => {
    await assert.rejects(transfer.forceTransfer(deps().d.ownerChanged, move(from, from)), { code: 'transfer_to_self' });
    await assert.rejects(transfer.forceTransfer(deps().d.ownerChanged, move('someone-else')), { status: 404 });
    await session('s-admin', 'oya-desktop');
    await assert.rejects(transfer.forceTransfer(deps().d.ownerChanged, move()), { code: 'desktop_connected' });
    await getConnection().delete('api_keys', { project: id });
    await assert.rejects(transfer.forceTransfer(deps().d.ownerChanged, move()), { status: 404 });
    assert.equal((await project()).transferPending, undefined, 'a refusal leaves no marker');
  });

  it('lets exactly one of an admin’s move and an owner’s accept win', async () => {
    const { code } = await transfer.offerTransfer(deps().d, from, id);
    await getConnection().upsert('profiles', [{ id: 'third', email: 'third@example.test', created_at: '2026-01-01' }]);
    const results = await Promise.allSettled([
      transfer.acceptTransfer(deps().d, 'third', code),
      transfer.forceTransfer(deps().d.ownerChanged, move()),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  });
});
