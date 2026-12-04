/** Project-scoped assistant definitions and sealed contact records in the transactional control store. */
import { randomUUID, createHash } from 'node:crypto';
import { control } from '../control/service.ts';
import { sealText, openText } from '../../platform/secrets.ts';
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import { privateChannelHelp } from './calendar/apps.ts';
import { clearCalendars } from './calendar/store.ts';
import { defaults, extensions } from './skills.ts';
import { LIMITS } from './constants.ts';

/** Reject malformed input without echoing private text. */
export function field(body, name: string, max: number): string {
  const value = body?.[name];
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new HttpError(Status.BAD_REQUEST, `Invalid ${name}`);
  return value.trim();
}

/** Namespaced opaque identifiers for contact and provider message keys. */
export const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
/** Sealed payload bound to the owning project, row kind and identity. */
export const pack = (kind, row, value) => sealText([kind, row.project, row.id].join('/'), value);
/** Opens a payload only for its original identity. */
export const unpack = (kind, row) => openText([kind, row.project, row.id].join('/'), row.value);
/** Keep private calendar answers and confirmation codes solely in the sender's encrypted delivery. */
export function resultPayload(turn, text, reply, privateCalendar, reaction?) {
  if (!privateCalendar) return { value: pack('turn', turn, { text, reply, ...(reaction && { reaction }) }) };
  const safeReply = turn.channel !== 'whatsapp' && reply === privateChannelHelp ? privateChannelHelp : null;
  const value = pack('turn', turn, { text: '[Private calendar request]', reply: safeReply });
  return { value, privateCalendar: true, inputHash: digest(turn.id, text) };
}
/** Missing resources share an error with another project's resources. */
export const missing = () => new HttpError(Status.NOT_FOUND, 'Assistant resource not found');
/** Look up a resource before exposing it or changing it. */
export async function owned(store, kind, project, id) {
  const row = await store.get(kind, id);
  if (!row || row.project !== project) throw missing();
  return row;
}

/** Only public definition fields are returned. */
export const view = (row) => {
  const data = unpack('assistant', row);
  delete data.program;
  delete data.programRevision;
  return { id: row.id, ...defaults, ...data };
};
/** Validate the editable fields before writing. */
const definition = (body) => ({
  ...(Object.hasOwn(body, 'browserProfileId') && { browserProfileId: body.browserProfileId }),
  name: field(body, 'name', LIMITS.name),
  instructions: field(body, 'instructions', LIMITS.instructions),
  ...(Object.hasOwn(body, 'model') && { model: body.model }),
});

/** Serialize enrollment with project deletion and concurrent creates. */
export async function create(project, body, store = control().store) {
  const data = definition(body);
  return store.transact(async (tx) => {
    await requireLive(tx, project);
    await requireCapacity(tx, project);
    const row = { id: randomUUID(), project };
    const extra = await extensions(tx, project, body);
    return view(tx.put('assistant', row.id, { ...row, value: pack('assistant', row, { ...data, ...extra }) }));
  });
}

/** List only assistants belonging to the authenticated project. */
export const list = async (project) => (await control().store.list('assistant', { project })).map(view);
/** Replace editable instructions without altering conversation identity. */
export const change = (project, id, body) =>
  control().store.transact(async (tx) => {
    if (Object.hasOwn(body, 'skillIds')) await tx.lock('project', project);
    await tx.lock('assistant', id);
    const row = await owned(tx, 'assistant', project, id);
    const extra = await extensions(tx, project, body);
    await revokeRemoved(tx, project, id, view(row).connections, extra.connections);
    const data = { ...unpack('assistant', row), ...definition(body), ...extra };
    return view(tx.put('assistant', id, { ...row, value: pack('assistant', row, data) }));
  });

/** Removing Calendar revokes its grants even while other apps stay enabled. */
async function revokeRemoved(tx, project, id, old, next) {
  const removed = next ? old.filter((app) => !next.includes(app)) : [];
  if (removed.length) await clearCalendars(tx, project, id, undefined, removed);
}
/** Confirm the locked project is still live. */
async function requireLive(tx, id) {
  await tx.lock('project', id);
  const row = await tx.get('project', id);
  if (!row?.key || row.deletedAt) throw missing();
}
/** Enforce the project definition cap under the project lock. */
async function requireCapacity(tx, project) {
  if ((await tx.list('assistant', { project })).length >= LIMITS.assistants)
    throw new HttpError(Status.CONFLICT, 'Assistant limit reached');
}
/** Delete private conversation data in the same transaction as its owner. */
export const remove = (scope, id) =>
  control().store.transact(async (tx) => {
    await tx.lock('assistant', id);
    await owned(tx, 'assistant', scope, id);
    await clearCalendars(tx, scope, id);
    for (const kind of CHILD_KINDS)
      for (const row of await tx.list(kind, { project: scope }))
        if (row.assistant === id) await tx.delete(kind, row.id);
    await tx.delete('assistant', id);
  });

/** Data erased alongside its assistant. */
const CHILD_KINDS = [
  'assistant_turn',
  'assistant_thread',
  'assistant_identity',
  'assistant_link',
  'assistant_device',
  'assistant_device_key',
  'assistant_delivery',
  'assistant_api',
];

/** Reading and updating the same definition preserves concurrent changes under the store's transaction fencing. */
export function changeModel(project, id, model) {
  return control().store.transact(async (tx) => {
    await tx.lock('assistant', id);
    const row = await owned(tx, 'assistant', project, id);
    return view(
      tx.put('assistant', id, { ...row, value: pack('assistant', row, { ...unpack('assistant', row), model }) }),
    );
  });
}
