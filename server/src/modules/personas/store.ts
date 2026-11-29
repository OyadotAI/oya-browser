/**
 * The in-memory persona table and its autosave. Every persona lives here while
 * the server runs; changes are marked dirty and written to the repository on a
 * timer, so a burst of changes is one write.
 */
import type { Persona } from './model.ts';
import type { PersonaRepository } from './repository.ts';
import { AUTOSAVE_MS } from './constants.ts';

/** Personas by id, saved to a repository when they change. */
export class PersonaStore {
  /** Where personas are loaded from and saved to. */
  declare private readonly repository: PersonaRepository;
  /** id -> persona. Personas are small and bounded by customer count. */
  declare private readonly personas: Map<string, Persona>;
  /** Set when personas changed since the last save. */
  declare private dirty: boolean;
  /** Ids deleted since the last save, removed from storage by the next one. */
  declare private readonly deleted: Set<string>;
  /** Changed profile IDs, so saving one profile cannot recreate another replica’s deletion. */
  declare private readonly modified: Set<string>;
  /** Serialize autosave with immediate durable reads. */
  private writing: Promise<void> = Promise.resolve();
  /** The autosave interval, once started. */
  declare private timer: ReturnType<typeof setInterval> | null;

  /** An empty table over `repository`; call restore() to load it. */
  constructor(repository: PersonaRepository) {
    this.repository = repository;
    this.personas = new Map();
    this.dirty = false;
    this.deleted = new Set();
    this.modified = new Set();
    this.timer = null;
  }

  /** The persona with this id, whoever owns it. */
  get(id: string) {
    return this.personas.get(id);
  }

  /** Every persona held. */
  all() {
    return [...this.personas.values()];
  }

  /** Adds or replaces a persona and marks the table for saving. */
  put(p: Persona) {
    this.personas.set(p.id, p);
    this.deleted.delete(p.id);
    this.touch(p.id);
  }

  /** Drops a persona and marks the table for saving. */
  delete(id: string) {
    this.personas.delete(id);
    this.deleted.add(id);
    this.modified.delete(id);
    this.dirty = true;
  }

  /** A held persona was changed in place: save it on the next tick. */
  touch(id?: string) {
    if (id) this.modified.add(id);
    this.dirty = true;
  }

  /**
   * Loads saved personas at startup. A failure fails the start: running on an
   * empty table would hand out new devices in place of the stored ones.
   */
  async restore() {
    for (const p of await this.repository.loadAll()) this.personas.set(p.id, p);
    if (this.personas.size) console.log(`[personas] restored ${this.personas.size}`);
  }

  /** Saves every persona when something changed, retrying on the next tick if the save fails. */
  async flush() {
    await this.persist().catch((e) => console.error('[personas] save failed:', e.message));
  }
  /** Complete pending writes before acknowledging a change visible to another replica. */
  persist() {
    const next = this.writing.then(() => this.write());
    this.writing = next.catch(() => {});
    return next;
  }
  /** Only save modified IDs; unchanged startup records may have since been deleted elsewhere. */
  private async write() {
    if (!this.dirty) return;
    const { updated, deleted } = this.takeChanges();
    try {
      await this.saveChanges(updated, deleted);
    } catch (e) {
      this.retryChanges(updated, deleted);
      throw e;
    }
  }
  /** Snapshot pending work before yielding to storage so later edits stay dirty. */
  private takeChanges() {
    const updated = [...this.modified],
      deleted = [...this.deleted];
    this.modified.clear();
    this.deleted.clear();
    this.dirty = false;
    return { updated, deleted };
  }
  /** Keep new changes made during an in-flight write for the next transaction. */
  private async saveChanges(updated, deleted) {
    await this.repository.saveAll(updated.map((id) => this.get(id)).filter(Boolean));
    await this.repository.remove(deleted);
  }
  /** Retry only still-applicable updates and deletions. */
  private retryChanges(updated, deleted) {
    for (const id of updated) if (this.get(id)) this.modified.add(id);
    for (const id of deleted) if (!this.get(id)) this.deleted.add(id);
    this.dirty = true;
  }
  /** Read durable owner-scoped data even on a worker started before the profile existed. */
  async owned(owner: string, id?: string) {
    await this.persist();
    if (this.repository.owned) return this.repository.owned(owner, id);
    return (await this.repository.loadAll()).filter((p) => p.owner === owner && (!id || id === p.id));
  }

  /** Write changes every `everyMs`. */
  startAutosave(everyMs = AUTOSAVE_MS) {
    this.timer = setInterval(() => this.flush().catch(() => {}), everyMs);
    this.timer.unref?.();
  }

  /** Stops autosave and writes out pending changes, for shutdown. */
  async drain() {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }

  /** Forgets every persona without saving. */
  clear() {
    this.personas.clear();
    this.modified.clear();
    this.deleted.clear();
    this.dirty = false;
  }
}
