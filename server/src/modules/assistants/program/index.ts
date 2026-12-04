/** Program authoring with project scope and revision checks; preview never submits a message. */
import { authoring } from './capacity.ts';
import { control } from '../../control/service.ts';
import { Status } from '../../../platform/http-status.ts';
import { HttpError } from '../../../platform/errors.ts';
import { owned, pack, unpack } from '../records.ts';
import { EMPTY_PROGRAM, PREVIEW_MESSAGE_PREFIX } from './constants.ts';
import { randomUUID } from 'node:crypto';
import { compile, definition, previewDefinition, invalid } from './definition.ts';
import { runtimeTrace } from './lifecycle.ts';
import { event, invoke } from './execute.ts';
import { connectionOf } from './connection.ts';
import { LIMITS } from '../constants.ts';
export { eventCatalog } from './catalog.ts';
export { observe, during, runtimeTrace } from './lifecycle.ts';
export { event, invoke, modelTools } from './execute.ts';
export { PROGRAM_LIMIT, EMPTY_PROGRAM } from './constants.ts';
export { API_KIND, openConnection, readConnection, saveConnection, deleteConnection } from './connection.ts';
/** Read the same sealed snapshot at runtime and in the editor. */
export function snapshot(row) {
  const data = unpack('assistant', row);
  return { revision: data.programRevision ?? 0, program: data.program ?? EMPTY_PROGRAM };
}
/** Check ownership before validating or executing any user-supplied draft. */
export async function readProgram(project, id) {
  return snapshot(await owned(control().store, 'assistant', project, id));
}
/**
 * Recheck scope and revision under the lock so a stale editor cannot overwrite another change. Only an
 * administrator may add, change or remove http tools: they decide what the administrator's API key is
 * used for. Anyone who may edit can still change everything else around them.
 */
export async function saveProgram(project, id, body, administrator = false) {
  await readProgram(project, id);
  const program = definition(body?.program);
  await authoring(project, () => compile(program));
  return control().store.transact((tx) => storeProgram(tx, project, id, program, body.revision, administrator));
}
/** The http tools exactly as stored, to tell whether a save changes any. */
const httpTools = (program) => JSON.stringify((program?.tools ?? []).filter((t) => t.kind === 'http'));
/** A stale revision conflicts; a change to the http tools by anyone but an administrator is refused. */
function mayStore(data, program, expected, administrator: boolean) {
  if ((data.programRevision ?? 0) !== expected)
    throw new HttpError(Status.CONFLICT, 'This assistant changed. Reload before saving.');
  if (!administrator && httpTools(data.program) !== httpTools(program))
    throw new HttpError(Status.FORBIDDEN, 'Only a project administrator can add, change or remove http tools.');
}
/** Compare the persisted revision while holding the same lock used by general assistant edits. */
async function storeProgram(tx, project, id, program, expected, administrator) {
  await tx.lock('assistant', id);
  const row = await owned(tx, 'assistant', project, id);
  const data = unpack('assistant', row);
  mayStore(data, program, expected, administrator);
  const revision = expected + 1;
  tx.put('assistant', id, { ...row, value: pack('assistant', row, { ...data, programRevision: revision, program }) });
  return { revision, program };
}
/**
 * Return step results for explicit sample input only, including the first failure. Only an
 * administrator's test may name a contact for an http tool: the call carries the administrator's
 * key, and an operator naming someone else's contact would read that contact's data.
 */
export async function previewProgram(project, id, body, administrator = false) {
  await readProgram(project, id);
  if (!['event', 'tool'].includes(body?.kind) || typeof body?.name !== 'string') invalid('Choose a function to test.');
  const program = previewDefinition(body.program, body.kind, body.name);
  const call = administrator ? await adminCall(id, body) : { connection: null, contact: null, channel: 'preview' };
  return authoring(project, () => preview(body, program, call));
}
/** An administrator's test calls the real API with the real key and, if named, a contact. */
const adminCall = async (id: string, body) => ({
  connection: await connectionOf(control().store, id),
  contact: testContact(body.contact),
  channel: 'preview',
  messageId: PREVIEW_MESSAGE_PREFIX + randomUUID(),
});
/** The contact a builder's test speaks for, or none: an http test then sends no contact header. */
const testContact = (v) => (typeof v === 'string' && v.trim() && v.length <= LIMITS.contact ? v : null);
/** Capture bounded sample failure details for the editor. */
async function preview(body, program, call) {
  const trace = runtimeTrace(false, true);
  try {
    const output = await run(body, program, call, trace);
    return { ok: true, output, trace, ...liveNote(call) };
  } catch (e) {
    return { ok: false, error: e.message, trace, ...liveNote(call) };
  }
}
/** Run the chosen event or tool once. */
const run = (body, program, call, trace) =>
  body.kind === 'event'
    ? event(program, body.name, body.input, trace)
    : invoke(program, body.name, body.input, trace, undefined, call);
/** A test that reached the real API says so, whatever the API answered; one refused before sending does not. */
const liveNote = (call) => (call.sent ? { live: true, note: 'This made a real request to your API.' } : {});
/** Whether the assistant's http tools can call out: a connection with a key is set. */
export const apiReady = async (id: string) => !!(await connectionOf(control().store, id))?.secret;
