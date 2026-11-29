/**
 * Unit tests for PersonaStore: the in-memory persona table, its dirty flag,
 * explicit deletion, and the autosave that retries a failed write on the next tick.
 */
import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { PersonaStore } from '../../../../src/modules/personas/store.ts';
import { shape } from '../../../../src/modules/personas/model.ts';
import { AUTOSAVE_MS } from '../../../../src/modules/personas/constants.ts';
import { MemoryPersonaRepository } from '../../support/personas.ts';

/** A minimal persona with this id. */
const persona = (id: string) => shape({ id, owner: 'o', name: id, seed: 1, createdAt: 't' });

describe('PersonaStore', () => {
  beforeEach(() => {
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it('holds personas by id', () => {
    const store = new PersonaStore(new MemoryPersonaRepository());
    const p = persona('a');
    store.put(p);
    assert.equal(store.get('a'), p);
    assert.deepEqual(store.all(), [p]);
    store.delete('a');
    assert.equal(store.get('a'), undefined);
  });

  it('saves only when something changed', async () => {
    const repo = new MemoryPersonaRepository();
    const store = new PersonaStore(repo);
    await store.flush();
    assert.equal(repo.saves, 0);
    store.put(persona('a'));
    await store.flush();
    await store.flush();
    assert.equal(repo.saves, 1);
  });

  it('saves after a persona changed in place', async () => {
    const repo = new MemoryPersonaRepository();
    const store = new PersonaStore(repo);
    store.touch();
    await store.flush();
    assert.equal(repo.saves, 1);
  });

  it('removes a deleted persona from storage on the next save', async () => {
    const repo = new MemoryPersonaRepository();
    const store = new PersonaStore(repo);
    store.put(persona('a'));
    store.put(persona('b'));
    await store.flush();
    store.delete('a');
    await store.flush();
    assert.deepEqual([...repo.rows.keys()], ['b']);
  });

  it('never removes a stored persona it did not delete, such as one another replica made', async () => {
    const repo = new MemoryPersonaRepository();
    await repo.saveAll([persona('elsewhere')]);
    const store = new PersonaStore(repo);
    store.put(persona('a'));
    await store.flush();
    assert.deepEqual([...repo.rows.keys()].sort(), ['a', 'elsewhere']);
  });

  it('retries a deletion whose save failed', async () => {
    const repo = new MemoryPersonaRepository();
    const store = new PersonaStore(repo);
    store.put(persona('a'));
    await store.flush();
    store.delete('a');
    repo.failWith = new Error('database down');
    await store.flush();
    repo.failWith = null;
    await store.flush();
    assert.equal(repo.rows.size, 0);
  });

  it('keeps changes marked after a failed save, and writes them on the next try', async () => {
    const repo = new MemoryPersonaRepository();
    const store = new PersonaStore(repo);
    store.put(persona('a'));
    repo.failWith = new Error('database down');
    await store.flush();
    assert.equal(repo.saves, 0);
    repo.failWith = null;
    await store.flush();
    assert.equal(repo.saves, 1);
  });

  it('loads saved personas on restore', async () => {
    const repo = new MemoryPersonaRepository();
    await repo.saveAll([persona('a'), persona('b')]);
    const store = new PersonaStore(repo);
    await store.restore();
    assert.deepEqual(
      store.all().map((p) => p.id),
      ['a', 'b'],
    );
  });

  it('fails a restore it cannot read, rather than starting empty and handing out new devices', async () => {
    const repo = new MemoryPersonaRepository();
    repo.failWith = new Error('unreachable');
    const store = new PersonaStore(repo);
    await assert.rejects(store.restore(), /unreachable/);
    assert.deepEqual(store.all(), []);
  });

  it('writes changes every autosave interval', async () => {
    mock.timers.enable({ apis: ['setInterval'] });
    const repo = new MemoryPersonaRepository();
    const store = new PersonaStore(repo);
    store.startAutosave();
    store.put(persona('a'));
    mock.timers.tick(AUTOSAVE_MS);
    await new Promise(setImmediate);
    assert.equal(repo.saves, 1);
    await store.drain();
  });

  it('stops autosaving on drain, after writing what is pending', async () => {
    mock.timers.enable({ apis: ['setInterval'] });
    const repo = new MemoryPersonaRepository();
    const store = new PersonaStore(repo);
    store.startAutosave(1000);
    store.put(persona('a'));
    await store.drain();
    assert.equal(repo.saves, 1);
    store.touch();
    mock.timers.tick(5000);
    await new Promise(setImmediate);
    assert.equal(repo.saves, 1);
  });

  it('forgets everything on clear, without saving', async () => {
    const repo = new MemoryPersonaRepository();
    const store = new PersonaStore(repo);
    store.put(persona('a'));
    store.delete('a');
    store.clear();
    await store.flush();
    assert.deepEqual([store.all(), repo.saves], [[], 0]);
  });
});

it('reads profile additions and deletions across live replicas without resurrecting stale rows', async () => {
  const repo = new MemoryPersonaRepository();
  const a = new PersonaStore(repo),
    b = new PersonaStore(repo);
  await b.restore();
  a.put(persona('uk'));
  await a.persist();
  assert.deepEqual(
    (await b.owned('o')).map((p) => p.id),
    ['uk'],
  );
  await b.restore();
  a.delete('uk');
  await a.persist();
  b.put(persona('fr'));
  await b.persist();
  assert.deepEqual(await b.owned('o', 'uk'), []);
});
