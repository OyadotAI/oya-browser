/**
 * What follows a project transfer once its transaction has committed: the
 * stored key moves to the new owner, every replica drops its cached owner, and
 * the project's marker is cleared. These run outside the transaction (the key
 * lives in another store), so a crash or a newer transfer in between leaves the
 * marker standing, and maintenance finishes the job from it.
 */
import { randomUUID } from 'node:crypto';
import { control } from '../service.ts';
import { projectKeyOwner, reassignProjectKey } from '../../auth/service.ts';
import { audit } from '../../../platform/audit.ts';

/** Drops every replica's cached owner of a project. */
export type OwnerChanged = (projectId: string) => Promise<void>;

/**
 * The marker a transfer leaves on its project until billing has followed it.
 * `id` is this marker's own: a settle clears only the marker it set, so a slow
 * settle never clears a newer transfer's. `from` and `by` let a repair audit it.
 */
export interface Marker {
  /** This marker's id. */
  id?: string;
  /** The owner billing must follow. */
  to: string;
  /** The owner before, when known. */
  from?: string | null;
  /** Who moved it: the new owner's accept ('owner') or an admin's id. */
  by?: string | null;
}

/** A new marker for a transfer from `from` to `to`, made by `by`. */
export const newMarker = (to: string, from: string | null, by: string | null): Marker => ({
  id: randomUUID(),
  to,
  from,
  by,
});

/**
 * Logs the transfer once, as soon as it commits: the settle that follows may
 * fail and be repaired later, and a repair is logged as one, not as a second
 * transfer. `actor` is the admin who moved it, else the new owner.
 */
function auditTransfer(project: string, m: Marker, actor?: string) {
  audit({
    action: 'project.transfer',
    actorUser: actor ?? m.to,
    targetType: 'project',
    targetId: project,
    meta: { from: m.from, to: m.to },
  });
}

/** After a transfer commits: logged once, then billing follows it. `actor` is the admin, if one moved it. */
export async function committed(project: string, m: Marker, ownerChanged: OwnerChanged, actor?: string) {
  auditTransfer(project, m, actor);
  await settle(project, m, ownerChanged);
}

/**
 * Billing follows the transfer marked by `m`. Best effort: what fails here is
 * repaired by maintenance while the marker stands, so the transfer itself still
 * succeeds. Answers whether this settle cleared the marker: false when it failed,
 * or when another settle (a replica's maintenance, the accept itself) got there first.
 */
export async function settle(project: string, m: Marker, ownerChanged?: OwnerChanged) {
  try {
    return await follow(project, m, ownerChanged);
  } catch (e) {
    console.error(`[transfer] ${project} has its new owner; billing catches up at the next maintenance:`, e.message);
    return false;
  }
}

/** In order: the stored key, every replica's caches, then the marker. */
async function follow(project: string, m: Marker, ownerChanged?: OwnerChanged) {
  // No row moved means the key was deleted meanwhile: keep the marker, so it is logged until someone looks.
  if (!(await reassignProjectKey(project, m.to))) throw new Error('no stored key opens this project any more');
  await ownerChanged?.(project);
  return clearMarker(project, m);
}

/**
 * Clears `m` if the project still has it. If someone newer owns the project,
 * the key this settle just moved may have overwritten theirs, so their transfer
 * is marked again for maintenance to finish (re-read after the move, so any
 * later owner change moves the key after this one did). Answers whether it cleared `m`.
 */
async function clearMarker(project: string, m: Marker): Promise<boolean> {
  return control().store.transact(async (tx) => {
    const p = await tx.get('project', project);
    if (!p || p.deletedAt) return false;
    if (p.ownerUser !== m.to)
      p.transferPending = newMarker(p.ownerUser, p.transferPending?.from ?? null, p.transferPending?.by ?? null);
    else if (p.transferPending?.id === m.id) return delete p.transferPending;
    return false;
  });
}

/** A project as maintenance lists it: only its id is trusted, the rest is read again. */
interface Listed {
  /** The project's id. */
  id: string;
  /** Set while billing has not followed a transfer yet. */
  transferPending?: unknown;
}

/** Maintenance: finishes every transfer a crash or a race left half done; one that fails waits for the next pass. */
export async function repairTransfers(projects: Listed[], ownerChanged?: OwnerChanged) {
  for (const { id } of projects.filter((x) => x.transferPending))
    await repairOne(id, ownerChanged).catch((e) => console.error(`[transfer] ${id} not repaired yet:`, e?.message));
}

/**
 * Repairs one project from its row as it is now, not as maintenance listed it:
 * a transfer that settled meanwhile is left alone. One with no stored key left
 * has nothing to bill, so its marker is cleared once, with a warning.
 */
async function repairOne(id: string, ownerChanged?: OwnerChanged) {
  const p = await control().store.get('project', id);
  const m: Marker | undefined = p?.transferPending;
  if (!p || p.deletedAt || !m || p.ownerUser !== m.to) return;
  if (!(await projectKeyOwner(id))) {
    console.warn(`[transfer] ${id} has no stored key any more; nothing to move`);
    return clearMarker(id, m);
  }
  if (await settle(id, m, ownerChanged)) auditRepair(id, m);
}

/** Logs a repair as one, naming the transfer it finished; no one acted, maintenance did. */
function auditRepair(id: string, m: Marker) {
  const meta = { from: m.from ?? null, to: m.to, by: m.by ?? null };
  audit({ action: 'project.transfer.repaired', actorUser: null, targetType: 'project', targetId: id, meta });
}
