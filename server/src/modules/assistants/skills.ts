/** Project-owned text skills and explicit capability assignments for managed assistants. */
import { randomUUID } from 'node:crypto';
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import { control } from '../control/service.ts';
import { field, owned, pack, unpack, missing } from './records.ts';
import { LIMITS } from './constants.ts';

/** Legacy definitions retain the capability available before plugin settings existed. */
export const defaults = { skillIds: [], plugins: ['public-web'], connections: [] };
/** Skill text is private to its owning project and never placed in a public lookup planner. */
const skillView = (row) => ({ id: row.id, ...unpack('skill', row) });
/** Overview for the project library. */
export const listSkills = async (project) =>
  (await control().store.list('assistant_skill', { project })).map(skillView);
/** Serialize additions under the project's bounded library. */
export async function createSkill(project, body) {
  const data = { name: field(body, 'name', LIMITS.name), instructions: field(body, 'instructions', LIMITS.skillText) };
  return control().store.transact(async (tx) => {
    await librarySpace(tx, project);
    const row = { id: randomUUID(), project };
    return skillView(tx.put('assistant_skill', row.id, { ...row, value: pack('skill', row, data) }));
  });
}
/** Lock the library before applying its project capacity. */
async function librarySpace(tx, project) {
  await tx.lock('project', project);
  const owner = await tx.get('project', project);
  if (!owner?.key || owner.deletedAt) throw missing();
  if ((await tx.list('assistant_skill', { project })).length >= LIMITS.library)
    throw invalid('Project skill limit reached');
}
/** Validate all assignments before any edit becomes visible. Omitted fields survive partial legacy updates. */
export async function extensions(tx, project, body) {
  const values: Record<string, string[]> = {};
  if (Object.hasOwn(body, 'plugins')) values.plugins = ids(body.plugins, 'plugins', 1, ['public-web']);
  if (Object.hasOwn(body, 'connections')) values.connections = connectionIds(body.connections);
  if (Object.hasOwn(body, 'skillIds')) {
    values.skillIds = ids(body.skillIds, 'skills', LIMITS.attachedSkills);
    await assignedSkills(tx, project, values.skillIds);
  }
  return values;
}
const connectionIds = (value) => ids(value, 'connections', 1, ['googlecalendar']);
/** Every skill reference must belong to the same project, even for a forged SDK payload. */
export const assignedSkills = (store, project, ids) =>
  Promise.all(ids.map(async (id) => skillView(await owned(store, 'assistant_skill', project, id))));
/** Limit prompt size and reject unsupported capabilities. */
function ids(value, label, limit, supported?: string[]) {
  if (!Array.isArray(value) || value.length > limit || new Set(value).size !== value.length)
    throw invalid('Invalid ' + label);
  const known = (id) =>
    typeof id === 'string' && id.length > 0 && id.length <= LIMITS.name && (!supported || supported.includes(id));
  if (!value.every(known)) throw invalid('Unknown ' + label);
  return value;
}
/** Let clients correct an unsupported or oversized selection. */
const invalid = (message) => new HttpError(Status.BAD_REQUEST, message);
