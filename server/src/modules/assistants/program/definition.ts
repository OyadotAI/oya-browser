/** Validate the full assistant-owned program before it is saved or previewed. */
import { HttpError } from '../../../platform/errors.ts';
import { Status } from '../../../platform/http-status.ts';
import { PROGRAM_LIMIT as limit, HTTP_PATH_CHARS } from './constants.ts';
import { eventCatalog } from './catalog.ts';
import { priorStep } from './workflow.ts';
import { sandbox } from './sandbox.ts';
import { httpInput, inputName, spec } from './inputs.ts';
/** Validation failures contain builder-facing context, never guest outputs. */
export function invalid(reason: string): never {
  throw new HttpError(Status.BAD_REQUEST, reason);
}
/** Object guards keep names like constructor out of JS and model tool dispatch. */
export const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Tool and input names are portable across the supported model providers. */
function name(v, label = 'Tool or input name') {
  const valid = typeof v === 'string' && v.length <= limit.name && /^[a-z][a-z0-9_]*$/.test(v);
  if (!valid || v in Object.prototype || v === 'read_public_web')
    invalid(label + ' must start with a lowercase letter and contain only lowercase letters, digits or underscores.');
  return v;
}
/** An http tool's input name may also be lowerCamel, because it is the field name the API itself uses. */
function apiName(v, label: string) {
  const valid = typeof v === 'string' && v.length <= limit.name && /^[a-z][a-zA-Z0-9_]*$/.test(v);
  if (!valid || v in Object.prototype)
    invalid(label + ' must start with a lowercase letter and contain only letters, digits or underscores.');
  return v;
}
/** Preserve the JavaScript source exactly while rejecting empty or oversized text. */
function text(v, max: number, label: string) {
  if (typeof v !== 'string' || !v.trim() || v.length > max) invalid('Invalid ' + label);
  return v;
}
/** Require arrays of bounded size before iterating their contents. */
function array(v, max) {
  if (!Array.isArray(v) || v.length > max) invalid('Invalid number of tools, steps or inputs.');
  return v;
}
/** Named inputs and tool names must resolve unambiguously. */
function unique(names) {
  if (new Set(names).size !== names.length) invalid('Names must be unique.');
  return names;
}
/** Workflows call only JS tools, preventing recursion and unbounded graphs. */
function steps(v) {
  const list = array(v, limit.steps);
  if (!list.length) invalid('Add at least one workflow step.');
  return list.map((s, i) => {
    if (!object(s) || !(s.from === 'input' || (i > 0 && s.from === 'previous') || priorStep(s.from, i)))
      invalid('Step ' + (i + 1) + ' must use Workflow input or an earlier step result.');
    return { tool: name(s.tool), from: s.from };
  });
}
/** Normalise the public model contract and keep executable code private from the model. */
function tool(t, index) {
  if (!object(t) || !Object.hasOwn(KINDS, t.kind)) invalid('Choose a function, workflow or http tool.');
  return KINDS[t.kind](t, contract(t, index));
}
/** A function's source and, when it has some, its attached data. */
const functionTool = (t, base) => ({
  ...base,
  code: text(t.code, limit.source, 'JavaScript'),
  ...(Object.hasOwn(t, 'data') && { data: t.data }),
});
/** A workflow's checked steps. */
const workflowTool = (t, base) => ({ ...base, steps: steps(t.steps) });
/** A call to the assistant's API: only GET or POST, to a path the tool's own inputs fill in. */
function httpTool(t, base) {
  if (!['GET', 'POST'].includes(t.method)) invalid('Choose GET or POST for ' + base.name + '.');
  return { ...base, method: t.method, path: path(t.path, base) };
}
/** Each tool kind's own fields, by kind. */
const KINDS = { function: functionTool, workflow: workflowTool, http: httpTool };
/** A path under the API's base: plain characters, no `..`, and every placeholder one of the tool's inputs. */
function path(v, tool) {
  const plain = typeof v === 'string' && v.length <= HTTP_PATH_CHARS && /^\/[A-Za-z0-9/_.{}-]*$/.test(v);
  const stray = plain && /[{}]/.test(v.replace(/\{[a-z][a-z0-9_]*\}/g, ''));
  if (!plain || stray || v.includes('//') || v.split('/').includes('..'))
    invalid('Give ' + tool.name + ' a path that starts with / and uses only letters, digits and / _ . - { }.');
  for (const [, k] of v.matchAll(/\{([a-z][a-z0-9_]*)\}/g)) placeholder(tool, k);
  return v;
}
/** A path placeholder must name one of the tool's inputs, and one that is always there. */
function placeholder(tool, k: string) {
  const input = tool.inputs.find((i) => inputName(i) === k);
  if (!input) invalid('Path uses {' + k + "}, which is not one of the tool's inputs.");
  if (spec(input).optional) invalid('Path uses {' + k + '}, which is optional; a path input must be required.');
}
/** Validate the shared model-facing contract for either tool kind. */
function contract(t, index) {
  return {
    name: name(t.name, 'Tool ' + (index + 1) + ' name'),
    description: text(t.description, limit.description, 'tool description'),
    inputs: uniqueInputs(array(t.inputs, limit.inputs).map((v, i) => inputOf(t, v, i))),
    kind: t.kind,
  };
}
/** One input: an http tool's may carry a type, be optional or be filled by Oya; any other tool's is a plain name. */
const inputOf = (t, v, i: number) =>
  t.kind === 'http' ? httpInput(v, t.name, i, apiName) : name(v, t.name + ' input ' + (i + 1));
/** Input names must be unique within a tool, whatever form each is saved in. */
function uniqueInputs(inputs) {
  unique(inputs.map(inputName));
  return inputs;
}
/** Reject unknown events and references on edits as well as creates. */
export function definition(raw) {
  checkEnvelope(raw);
  return { events: eventBodies(raw.events), tools: registry(raw.tools) };
}
/** Bound the whole draft even when only testing a single dependency chain. */
function checkEnvelope(raw) {
  if (!object(raw) || !object(raw.events)) invalid('Invalid assistant program.');
  const tools = array(raw.tools, limit.tools);
  const budget = { bytes: 0 };
  const metadata = tools.map((t) => executableFields(t, budget));
  if (JSON.stringify({ ...raw, tools: metadata }).length > limit.definition) invalid('Invalid assistant program.');
}
/** Count only explicit function attachments against their own budget; all remaining fields retain the executable limit. */
function executableFields(tool, budget) {
  if (!object(tool) || !Object.hasOwn(tool, 'data')) return tool;
  if (tool.kind !== 'function') invalid('Only functions can have attached data.');
  const { data, ...fields } = tool;
  budget.bytes += Buffer.byteLength(JSON.stringify(data));
  if (budget.bytes > limit.attachmentBytes) invalid('Attached function data exceeds the program limit.');
  return fields;
}
/** A sample can run while unrelated tools are still being written. Saving validates the full registry. */
export function previewDefinition(raw, kind, target) {
  checkEnvelope(raw);
  if (kind === 'event') {
    const events = Object.hasOwn(raw.events, target) ? { [target]: raw.events[target] } : {};
    return definition({ events, tools: [] });
  }
  return previewTool(raw, target);
}
/** Include only the selected function or the functions its workflow calls. */
function previewTool(raw, target) {
  const chosen = raw.tools.filter((t) => t?.name === target);
  if (chosen.length !== 1) invalid('Select a uniquely named tool to test.');
  const deps = new Set(chosen[0].kind === 'workflow' ? array(chosen[0].steps, limit.steps).map((s) => s?.tool) : []);
  const prefix = chosen[0].kind === 'workflow' ? 'workflow.' : 'tool.';
  const events = Object.fromEntries(Object.entries(raw.events).filter(([k]) => k.startsWith(prefix)));
  return definition({ events, tools: raw.tools.filter((t) => t?.name === target || deps.has(t?.name)) });
}
/** Validate lifecycle names and bodies before accepting the definition. */
function eventBodies(events) {
  return Object.fromEntries(
    Object.entries(events).map(([k, v]) => {
      if (!eventCatalog.some((e) => e.name === k)) invalid('Unknown assistant event.');
      return [k, text(v, limit.source, 'event JavaScript')];
    }),
  );
}
/** Resolve all step references in this assistant before execution. */
function registry(raw) {
  const tools = array(raw, limit.tools).map(tool);
  unique(tools.map((t) => t.name));
  const functions = new Set(tools.filter((t) => t.kind === 'function').map((t) => t.name));
  if (tools.some((t) => 'steps' in t && t.steps.some((s) => !functions.has(s.tool))))
    invalid('Every step must reference a saved JavaScript function.');
  return tools;
}
/** Compile every body without invoking it; an invalid draft never replaces a working definition. */
export async function compile(program) {
  const events = Object.values(program.events).map((code) => ({ code, compile: true }));
  const functions = program.tools.filter((t) => t.kind === 'function').map(compileItem);
  const items = [...events, ...functions];
  if (items.length) await sandbox(items).catch((e) => invalid(e.message));
}
/** Compile with the data parameter only for functions that declare an attachment. */
const compileItem = (t) => ({ code: t.code, compile: true, hasData: Object.hasOwn(t, 'data') });
