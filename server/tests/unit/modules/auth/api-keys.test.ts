/**
 * Unit tests for per-user API keys on the tests' own storage: registering a
 * key claims its project for the user, owners are resolved and cached, keys are
 * minted with projects, and a user lists and deletes only their own keys;
 * deleting one ends its live browser sockets and gateway sessions.
 */
import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Status } from '../../../../src/platform/http-status.ts';
import { ownDataDir } from '../../support/data-dir.ts';

ownDataDir('oya-api-keys-');
/** A key listed in API_KEYS, as a deployment's own integration key is; set before the modules read it. */
const ENV_KEY = 'env-integration-key'.padEnd(32, 'e');
process.env.API_KEYS = [process.env.API_KEYS, ENV_KEY].filter(Boolean).join(',');
const apiKeys = await import('../../../../src/modules/auth/api-keys.ts');
const keys = await import('../../../../src/modules/auth/keys.ts');
const { findKey } = await import('../../../../src/modules/auth/repository.ts');
const { getConnection } = await import('../../../../src/platform/storage/index.ts');
const { OWNER_CACHE_TTL_MS, OWNER_RETRY_AFTER_S } = await import('../../../../src/modules/auth/constants.ts');
const { control, projectId } = await import('../../../../src/modules/control/service.ts');
const { registry } = await import('../../../../src/modules/browsers/registry.ts');
const { sessions } = await import('../../../../src/modules/gateway/service.ts');
// Loaded for the revocation listeners they register.
await import('../../../../src/modules/browsers/connection/admission.ts');
const { FakeSocket } = await import('../../support/fakes.ts');

/** The stored project row for a key. */
const projectOf = (key: string) => control().store.get('project', projectId(key));

describe('getKeyOwner', () => {
  it('finds no owner for a missing or unknown key', async () => {
    assert.equal(await apiKeys.getKeyOwner(''), null);
    assert.equal(await apiKeys.getKeyOwner(keys.generateKey()), null);
  });

  it('answers 503 owner_unavailable, never "no owner", when storage cannot be read', async () => {
    const select = mock.method(getConnection(), 'select', async () => {
      throw new Error('pool exhausted');
    });
    const unavailable = { status: Status.UNAVAILABLE, code: 'owner_unavailable', retryAfter: OWNER_RETRY_AFTER_S };
    await assert.rejects(apiKeys.getKeyOwner(keys.generateKey()), unavailable);
    await assert.rejects(apiKeys.isUnclaimedAgentKey(keys.generateKey()), unavailable);
    select.mock.restore();
  });

  describe('cached owners', () => {
    /** Moves a stored key to `userId`, as a transfer does, behind the cache's back. */
    const moveKey = (key: string, userId: string) =>
      getConnection().update('api_keys', { key_hash: keys.keyDigest(key) }, { user_id: userId });
    /** Makes every read of api_keys fail until restored. */
    const breakStorage = () =>
      mock.method(getConnection(), 'select', async () => {
        throw new Error('pool exhausted');
      });

    afterEach(() => mock.timers.reset());

    it('reads the owner again once the cached one is older than the TTL', async () => {
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const key = keys.generateKey();
      await apiKeys.registerApiKey(key, 'user-old', 'ttl');
      await moveKey(key, 'user-new');
      assert.equal(await apiKeys.getKeyOwner(key), 'user-old', 'fresh entries are served from cache');
      mock.timers.tick(OWNER_CACHE_TTL_MS);
      assert.equal(await apiKeys.getKeyOwner(key), 'user-new');
    });

    it('serves the expired owner while storage cannot be read, and 503s with none cached', async () => {
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const key = keys.generateKey();
      await apiKeys.registerApiKey(key, 'user-stale', 'stale');
      mock.timers.tick(OWNER_CACHE_TTL_MS);
      const select = breakStorage();
      assert.equal(await apiKeys.getKeyOwner(key), 'user-stale');
      await assert.rejects(apiKeys.getKeyOwner(keys.generateKey()), { code: 'owner_unavailable' });
      select.mock.restore();
    });

    it('reads storage again only after a pause while it is down, not on every request', async () => {
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const key = keys.generateKey();
      await apiKeys.registerApiKey(key, 'user-stale', 'backoff');
      mock.timers.tick(OWNER_CACHE_TTL_MS);
      const select = breakStorage();
      mock.method(console, 'warn', () => {});
      mock.method(console, 'error', () => {});
      await apiKeys.getKeyOwner(key);
      await apiKeys.getKeyOwner(key);
      assert.equal(select.mock.callCount(), 1);
      mock.timers.tick(OWNER_RETRY_AFTER_S * 1000);
      await apiKeys.getKeyOwner(key);
      assert.equal(select.mock.callCount(), 2);
      mock.restoreAll();
    });

    it('drops the owner of a key deleted elsewhere, so a later outage never serves it', async () => {
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const key = keys.generateKey();
      await apiKeys.registerApiKey(key, 'user-gone', 'deleted');
      assert.equal(await apiKeys.getKeyOwner(key), 'user-gone');
      await getConnection().delete('api_keys', { key_hash: keys.keyDigest(key) });
      mock.timers.tick(OWNER_CACHE_TTL_MS);
      assert.equal(await apiKeys.getKeyOwner(key), null);
      breakStorage();
      await assert.rejects(apiKeys.getKeyOwner(key), { code: 'owner_unavailable' });
      mock.restoreAll();
    });

    it('expiring every owner reads each again, and still serves it while storage is down', async () => {
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const [moved, held] = [keys.generateKey(), keys.generateKey()];
      await apiKeys.registerApiKey(moved, 'user-old', 'moved');
      await apiKeys.registerApiKey(held, 'user-held', 'held');
      assert.equal(await apiKeys.getKeyOwner(held), 'user-held');
      await moveKey(moved, 'user-new');
      apiKeys.expireOwners();
      assert.equal(await apiKeys.getKeyOwner(moved), 'user-new');
      apiKeys.expireOwners();
      breakStorage();
      mock.method(console, 'warn', () => {});
      assert.equal(await apiKeys.getKeyOwner(held), 'user-held', 'not a 503');
      mock.restoreAll();
    });

    it('forgets only the named project’s owner', async () => {
      const [moved, kept] = [keys.generateKey(), keys.generateKey()];
      await apiKeys.registerApiKey(moved, 'user-a', 'moved');
      await apiKeys.registerApiKey(kept, 'user-a', 'kept');
      await moveKey(moved, 'user-b');
      await moveKey(kept, 'user-b');
      apiKeys.forgetOwner(projectId(moved));
      assert.deepEqual([await apiKeys.getKeyOwner(moved), await apiKeys.getKeyOwner(kept)], ['user-b', 'user-a']);
    });

    it('does not cache an answer read before the owner was forgotten', async () => {
      const key = keys.generateKey();
      await apiKeys.registerApiKey(key, 'user-a', 'race');
      apiKeys.forgetOwner(projectId(key));
      const select = mock.method(getConnection(), 'select', async () => {
        apiKeys.forgetOwner(projectId(key)); // a transfer lands while this read is in flight
        return [{ user_id: 'user-a' }];
      });
      assert.equal(await apiKeys.getKeyOwner(key), 'user-a');
      select.mock.restore();
      await moveKey(key, 'user-b');
      assert.equal(await apiKeys.getKeyOwner(key), 'user-b', 'the in-flight answer was not cached');
    });
  });

  it('tells an unavailable owner apart from any other error', () => {
    assert.equal(apiKeys.isOwnerUnavailable(apiKeys.ownerUnavailable()), true);
    assert.equal(apiKeys.isOwnerUnavailable(new Error('boom')), false);
    assert.equal(apiKeys.isOwnerUnavailable(undefined), false);
  });
});

describe('registeredOwner', () => {
  it('names who registered a key listed in API_KEYS, which getKeyOwner leaves ownerless on purpose', async () => {
    await apiKeys.registerApiKey(ENV_KEY, 'user-env', 'Integration');
    assert.equal(await apiKeys.getKeyOwner(ENV_KEY), null, 'an env key keeps off its owner’s model settings');
    assert.equal(await apiKeys.registeredOwner(ENV_KEY), 'user-env');
  });

  it('finds nobody for a key nobody registered', async () => {
    assert.equal(await apiKeys.registeredOwner(keys.generateKey()), null);
  });
});

describe('registerApiKey', () => {
  it('makes the key valid, owned by the user, and claims its project', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-a', 'Checkout bot');
    assert.equal(keys.validateApiKey(key), true);
    assert.equal(await apiKeys.getKeyOwner(key), 'user-a');
    const project = await projectOf(key);
    assert.equal(project.ownerUser, 'user-a');
    assert.equal(project.name, 'Checkout bot', 'a new project takes its key’s label');
  });

  it('never stores the key in the clear on its project', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-a', 'x');
    assert.ok(!JSON.stringify(await projectOf(key)).includes(key));
  });

  it('cuts a long label to the project-name limit', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-a', 'n'.repeat(150));
    assert.equal((await projectOf(key)).name.length, 100);
  });

  it('keeps the default project name without a label', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-a');
    assert.match((await projectOf(key)).name, /^Project [0-9a-f]{6}$/);
  });

  it('opens an unowned project for a key with no user', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, null, 'label');
    assert.equal(keys.validateApiKey(key), true);
    const project = await projectOf(key);
    assert.equal(project.ownerUser, undefined);
    assert.match(project.name, /^Project /, 'only a user’s key names its project');
  });

  it('refuses to hand a project owned by one account to another', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-a', 'mine');
    await assert.rejects(apiKeys.registerApiKey(key, 'user-b', 'theirs'), {
      status: Status.FORBIDDEN,
      message: 'Key cannot be imported',
    });
    const project = await projectOf(key);
    assert.deepEqual([project.ownerUser, project.name], ['user-a', 'mine']);
    assert.equal(await apiKeys.getKeyOwner(key), 'user-a', 'a refused import does not re-own the key');
  });

  it('lets the owner register the same key again', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-a', 'first');
    await apiKeys.registerApiKey(key, 'user-a', 'second');
    assert.equal((await projectOf(key)).ownerUser, 'user-a');
  });

  it('leaves a revoked key dead when another account tries to import it', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-a', 'mine');
    await apiKeys.deleteApiKey(keys.keyDigest(key), 'user-a');
    await assert.rejects(apiKeys.registerApiKey(key, 'user-b', 'theirs'), { status: Status.FORBIDDEN });
    assert.equal(await findKey(keys.keyDigest(key)), null, 'the refused import stores no row');
    assert.equal(await keys.validateApiKey(key), false);
    assert.equal(await apiKeys.registeredOwner(key), null);
  });

  it('lets the owner restore a key they revoked', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-a', 'mine');
    await apiKeys.deleteApiKey(keys.keyDigest(key), 'user-a');
    await apiKeys.registerApiKey(key, 'user-a', 'mine');
    assert.equal(await keys.validateApiKey(key), true);
    assert.equal(await apiKeys.registeredOwner(key), 'user-a');
  });
});

describe('claimAgentApiKey', () => {
  /** What every refused claim answers. */
  const refused = { status: Status.FORBIDDEN, message: /^This key cannot be claimed\./ };

  it('hands an agent’s unclaimed key and its project to the person claiming it', async () => {
    const key = await apiKeys.registerAgentKey('agent@example.com');
    assert.equal(await apiKeys.claimAgentApiKey(key, 'user-claim'), true);
    assert.equal(await apiKeys.registeredOwner(key), 'user-claim');
    assert.equal((await projectOf(key)).ownerUser, 'user-claim');
    assert.equal(await apiKeys.isUnclaimedAgentKey(key), false);
  });

  it('refuses a key no agent was issued, and creates neither a row nor a project', async () => {
    const key = keys.generateKey();
    await assert.rejects(apiKeys.claimAgentApiKey(key, 'user-claim'), refused);
    assert.equal(await findKey(keys.keyDigest(key)), null);
    assert.equal(await projectOf(key), null);
  });

  it('refuses a key that is already on another account', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-a', 'mine');
    await assert.rejects(apiKeys.claimAgentApiKey(key, 'user-b'), refused);
    assert.equal(await apiKeys.registeredOwner(key), 'user-a');
  });

  it('refuses a key an operator provisioned, which no agent made', async () => {
    const [key] = await apiKeys.provisionKeys(1);
    await assert.rejects(apiKeys.claimAgentApiKey(key, 'user-claim'), refused);
    assert.equal(await apiKeys.registeredOwner(key), null);
  });

  it('answers false, not a refusal, when the owner claims their own key again', async () => {
    const key = await apiKeys.registerAgentKey('agent@example.com');
    await apiKeys.claimAgentApiKey(key, 'user-claim');
    assert.equal(await apiKeys.claimAgentApiKey(key, 'user-claim'), false);
  });

  it('finishes claiming the project when a retry follows a claim that failed halfway', async () => {
    const key = await apiKeys.registerAgentKey('agent@example.com');
    const transact = mock.method(control().store, 'transact', async () => {
      throw new Error('store unavailable');
    });
    await assert.rejects(apiKeys.claimAgentApiKey(key, 'user-retry'), /store unavailable/);
    transact.mock.restore();
    assert.equal(await apiKeys.claimAgentApiKey(key, 'user-retry'), false);
    assert.equal((await projectOf(key)).ownerUser, 'user-retry');
  });

  it('lets only one of two people racing for the same claim link win', async () => {
    const key = await apiKeys.registerAgentKey('agent@example.com');
    const results = await Promise.allSettled(['user-x', 'user-y'].map((u) => apiKeys.claimAgentApiKey(key, u)));
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    const winner = await apiKeys.registeredOwner(key);
    assert.equal((await projectOf(key)).ownerUser, winner);
  });
});

describe('provisionKeys', () => {
  it('mints the requested number of distinct valid keys, each with a project', async () => {
    const minted = await apiKeys.provisionKeys(3);
    assert.equal(new Set(minted).size, 3);
    for (const key of minted) {
      assert.equal(keys.validateApiKey(key), true);
      assert.ok(await projectOf(key));
      assert.equal(await apiKeys.getKeyOwner(key), null, 'a minted key belongs to nobody yet');
    }
  });

  it('mints nothing for zero', async () => {
    assert.deepEqual(await apiKeys.provisionKeys(0), []);
  });
});

describe('listing and deleting keys', () => {
  it('lists a user’s keys by digest and prefix, never the key', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-list', 'listed');
    const [listed] = await apiKeys.listApiKeys('user-list');
    assert.deepEqual([listed.id, listed.prefix, listed.label], [keys.keyDigest(key), key.slice(0, 8), 'listed']);
    assert.ok(!JSON.stringify(listed).includes(key));
  });

  it('lists nothing for a user with no keys', async () => {
    assert.deepEqual(await apiKeys.listApiKeys('user-none'), []);
  });

  it('deletes a user’s own key, after which it no longer validates', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-del');
    await apiKeys.deleteApiKey(keys.keyDigest(key), 'user-del');
    assert.equal(keys.validateApiKey(key), false);
    assert.deepEqual(await apiKeys.listApiKeys('user-del'), []);
  });

  it('answers 404 for another user’s key, and leaves it', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-own');
    await assert.rejects(apiKeys.deleteApiKey(keys.keyDigest(key), 'user-other'), { status: Status.NOT_FOUND });
    assert.equal((await apiKeys.listApiKeys('user-own')).length, 1);
  });

  it('records a last use, and does not fail for an unknown key', async () => {
    assert.equal(await apiKeys.touchApiKey('anything'), undefined);
  });
});

describe('key expiry', () => {
  /** A fixed clock, so expiry times are exact. */
  const NOW = Date.parse('2026-01-01T00:00:00.000Z');

  it('never expires a key created without expiresInDays when there is no cap', () => {
    assert.equal(apiKeys.keyExpiry(undefined, null, NOW), null);
  });

  it('expires a key the requested number of days from now', () => {
    assert.equal(apiKeys.keyExpiry(30, null, NOW), '2026-01-31T00:00:00.000Z');
  });

  for (const bad of [0, 3651, 1.5, '30', -1])
    it(`refuses expiresInDays ${JSON.stringify(bad)} with 400`, () => {
      assert.throws(() => apiKeys.keyExpiry(bad, null, NOW), { status: Status.BAD_REQUEST });
    });

  it('caps a requested lifetime at the operator maximum', () => {
    assert.equal(apiKeys.keyExpiry(365, 90, NOW), apiKeys.keyExpiry(90, null, NOW));
  });

  it('gives a never-expiring request the operator maximum', () => {
    assert.equal(apiKeys.keyExpiry(undefined, 90, NOW), apiKeys.keyExpiry(90, null, NOW));
  });

  it('keeps a shorter lifetime than the operator maximum', () => {
    assert.equal(apiKeys.keyExpiry(30, 90, NOW), apiKeys.keyExpiry(30, null, NOW));
  });

  it('lists a key’s expiry, and null for a key that never expires', async () => {
    const [dated, never] = [keys.generateKey(), keys.generateKey()];
    await apiKeys.registerApiKey(dated, 'user-expiry', 'dated', '2030-01-01T00:00:00.000Z');
    await apiKeys.registerApiKey(never, 'user-expiry-never', 'never');
    assert.equal((await apiKeys.listApiKeys('user-expiry'))[0].expires_at, '2030-01-01T00:00:00.000Z');
    assert.equal((await apiKeys.listApiKeys('user-expiry-never'))[0].expires_at, null);
  });

  it('keeps a key’s expiry when its owner re-imports it', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-reimport', 'x', '2030-01-01T00:00:00.000Z');
    await apiKeys.registerApiKey(key, 'user-reimport', 'x', null);
    assert.equal((await apiKeys.listApiKeys('user-reimport'))[0].expires_at, '2030-01-01T00:00:00.000Z');
  });
});

describe('revoking a key', () => {
  it('drops the key’s browsers and ends its gateway sessions, and leaves other keys’', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-rev');
    const [mine, theirs] = [new FakeSocket(), new FakeSocket()];
    registry.add('rev-mine', { ws: mine, apiKey: key, name: 'Mine' } as any);
    registry.add('rev-theirs', { ws: theirs, apiKey: 'other-key', name: 'Theirs' } as any);
    const destroy = mock.fn(async () => {});
    sessions.set('rev-session', { apiKey: key, destroy } as any);
    await apiKeys.deleteApiKey(keys.keyDigest(key), 'user-rev');
    sessions.delete('rev-session');
    assert.deepEqual([registry.get('rev-mine'), mine.closed?.reason], [undefined, 'API key revoked']);
    assert.ok(registry.get('rev-theirs'));
    assert.deepEqual(destroy.mock.calls[0].arguments, ['API key revoked']);
    registry.remove('rev-theirs');
  });

  it('tells every listener even when one of them fails', async () => {
    const key = keys.generateKey();
    await apiKeys.registerApiKey(key, 'user-rev2');
    mock.method(console, 'error', () => {});
    const heard: string[] = [];
    apiKeys.onKeyRevoked(() => {
      throw new Error('boom');
    });
    apiKeys.onKeyRevoked((digest) => heard.push(digest));
    await apiKeys.deleteApiKey(keys.keyDigest(key), 'user-rev2');
    assert.deepEqual(heard, [keys.keyDigest(key)]);
    mock.restoreAll();
  });
});
