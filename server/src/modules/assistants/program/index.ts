/** Program authoring with project scope and revision checks; preview never submits a message. */
import { authoring } from './capacity.ts';
import { control } from '../../control/service.ts';
import { Status } from '../../../platform/http-status.ts';
import { HttpError } from '../../../platform/errors.ts';
import { owned, pack, unpack } from '../records.ts';
import { EMPTY_PROGRAM } from './constants.ts';
import { compile, definition, previewDefinition, invalid } from './definition.ts';
import { runtimeTrace } from './lifecycle.ts';
import { event, invoke } from './execute.ts';
export { eventCatalog } from './catalog.ts';
export { observe, during, runtimeTrace } from './lifecycle.ts';
export { event, invoke, modelTools } from './execute.ts';
export { PROGRAM_LIMIT, EMPTY_PROGRAM } from './constants.ts';
/** Read the same sealed snapshot at runtime and in the editor. */
export function snapshot(row) {
  const data = unpack('assistant', row);
  return { revision: data.programRevision ?? 0, program: data.program ?? EMPTY_PROGRAM };
}
/** Check ownership before validating or executing any user-supplied draft. */
export async function readProgram(project, id) {
  return snapshot(await owned(control().store, 'assistant', project, id));
}
/** Recheck scope and revision under the lock so a stale editor cannot overwrite another change. */
export async function saveProgram(project, id, body) {
  await readProgram(project, id);
  const program = definition(body?.program);
  await authoring(project, () => compile(program));
  return control().store.transact((tx) => storeProgram(tx, project, id, program, body.revision));
}
/** Compare the persisted revision while holding the same lock used by general assistant edits. */
async function storeProgram(tx, project, id, program, expected) {
  await tx.lock('assistant', id);
  const row = await owned(tx, 'assistant', project, id);
  const data = unpack('assistant', row);
  if ((data.programRevision ?? 0) !== expected)
    throw new HttpError(Status.CONFLICT, 'This assistant changed. Reload before saving.');
  const revision = expected + 1;
  tx.put('assistant', id, { ...row, value: pack('assistant', row, { ...data, programRevision: revision, program }) });
  return { revision, program };
}
/** Return step results for explicit sample input only, including the first failure. */
export async function previewProgram(project, id, body) {
  await readProgram(project, id);
  if (!['event', 'tool'].includes(body?.kind) || typeof body?.name !== 'string') invalid('Choose a function to test.');
  const program = previewDefinition(body.program, body.kind, body.name);
  return authoring(project, () => preview(body, program));
}
/** Capture bounded sample failure details for the editor. */
async function preview(body, program) {
  const trace = runtimeTrace(false, true);
  try {
    const run = body.kind === 'event' ? event : invoke;
    const output = await run(program, body.name, body.input, trace);
    return { ok: true, output, trace };
  } catch (e) {
    return { ok: false, error: e.message, trace };
  }
}
