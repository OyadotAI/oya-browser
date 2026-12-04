/** Shared event, function and linear workflow execution for draft tests and real turns. */
import { PROGRAM_LIMIT as limit } from './constants.ts';
import { invalid, object } from './definition.ts';
import { eventCatalog } from './catalog.ts';
import { during, previewing } from './lifecycle.ts';
import { requiredInputs, sourceLabel } from './workflow.ts';
import { sandbox } from './sandbox.ts';
import { callHttp, type CallContext } from './http.ts';
import { checkArgs, filled, modelInputs } from './inputs.ts';
/** Keep arguments and intermediate outputs JSON-only and bounded before cloning them to a worker. */
function bounded(input) {
  const data = JSON.stringify(input);
  if (!data || data.length > limit.input) invalid('Input exceeds the function limit.');
  return input;
}
/** Require each declared input by name before executing a tool. */
function inputs(tool, input, source = '') {
  const missing = tool.inputs.filter((k) => !object(input) || !Object.hasOwn(input, k));
  if (missing.length) invalid(tool.name + ' needs ' + missing.join(', ') + source + '.');
  if (!object(input)) invalid(tool.name + ' needs a JSON object' + source + '.');
}
/** Record an actual step result for previews. Normal channel messages never receive traces. */
async function step(trace, fn, input, signal?: AbortSignal, observer = false) {
  bounded(input);
  try {
    return await evaluated(trace, fn, input, signal, observer);
  } catch (e) {
    const detail = previewing(trace) ? { input, ...(e.logs?.length && { logs: e.logs }) } : {};
    trace.push({ name: fn.name, status: 'failed', error: e.message, ...detail });
    throw e;
  }
}
/** Keep guest output and console lines only in authenticated draft samples. */
async function evaluated(trace, fn, input, signal, observer) {
  const capture = previewing(trace);
  const { name, code, data } = fn;
  const item = { code, input, capture, event: name.includes('.'), observer, data, hasData: Object.hasOwn(fn, 'data') };
  const [{ output, logs, error }] = await sandbox([item], signal);
  if (error) throw Object.assign(Error(error), { logs });
  trace.push({ name, status: 'completed', ...(capture && { input, output }), ...(logs?.length && { logs }) });
  return output;
}
/** One failed step stops execution and preserves the remaining step names for inspection. */
async function workflow(program, tool, input, trace, signal?: AbortSignal) {
  const results = [];
  for (const [index, s] of tool.steps.entries()) {
    const from = s.from === 'previous' ? index : s.from;
    const args = from === 'input' ? input : results[from - 1];
    results.push(await workflowStep(program, tool, index, s, args, trace, signal));
  }
  return results.at(-1);
}
/** Record steps that cannot run after a failure. */
async function workflowStep(program, tool, index, s, args, trace, signal?: AbortSignal) {
  const fn = program.tools.find((t) => t.name === s.tool);
  try {
    return await observedStep(program, tool, index, fn, args, trace, signal);
  } catch (e) {
    for (const later of tool.steps.slice(index + 1)) trace.push({ name: later.tool, status: 'skipped' });
    throw e;
  }
}
/** Dispatch exactly one source-resolved step through the execution observers. */
function observedStep(program, tool, index, fn, args, trace, signal) {
  const info = { workflow: tool.name, step: index + 1, tool: fn.name };
  const source = sourceLabel(tool.steps, index);
  return during(program, 'workflow.step', info, trace, signal, () =>
    functionStep(fn, args, trace, info.step, source, signal),
  );
}
/** Missing input and guest exceptions both produce the failing step in the trace. */
async function functionStep(fn, input, trace, index, source, signal?: AbortSignal) {
  try {
    inputs({ ...fn, name: 'Step ' + index + ' · ' + fn.name }, input, ' from ' + source);
  } catch (e) {
    trace.push({ name: fn.name, status: 'failed', error: e.message, ...(previewing(trace) && { input }) });
    throw e;
  }
  return step(trace, fn, input, signal);
}
/**
 * Named model tools and draft tests resolve only within this assistant's validated registry. `call`
 * carries what an http tool needs from the turn (its API and the contact); the model never sets it.
 */
export async function invoke(program, target, input, trace, signal?: AbortSignal, call?: CallContext) {
  const tool = program.tools.find((t) => t.name === target);
  if (!tool) invalid('Unknown assistant tool.');
  const flow = tool.kind === 'workflow';
  const info = flow ? { workflow: target } : { tool: target };
  return during(program, flow ? 'workflow' : 'tool', info, trace, signal, () => {
    checkCall(tool, program, bounded(input));
    return RUN[tool.kind](program, tool, input, trace, signal, call);
  });
}
/** How each saved tool kind runs; definition() admits only these kinds. */
const RUN = {
  function: (_program, tool, input, trace, signal) => step(trace, tool, input, signal),
  workflow: (program, tool, input, trace, signal) => workflow(program, tool, input, trace, signal),
  http: (_program, tool, input, trace, signal, call) =>
    callHttp(tool, filled(tool, input, call?.messageId), call, trace, signal),
};
/** Validate top-level declarations; report original-input step requirements at their consuming step. */
function checkCall(tool, program, input) {
  if (tool.kind === 'http') return checkArgs(tool, input);
  if (tool.kind !== 'workflow') return inputs(tool, input);
  const consumed = requiredInputs({ ...tool, inputs: [] }, program.tools);
  inputs({ ...tool, inputs: tool.inputs.filter((key) => !consumed.includes(key)) }, input);
}
/** Events accept a narrow result contract so malformed output cannot replace an outgoing message. */
export async function event(program, target, input, trace) {
  if (!eventCatalog.some((e) => e.name === target) || !Object.hasOwn(program.events, target))
    invalid('Unknown event function.');
  const observer = !['reply.prepared', 'message.received'].includes(target);
  const value = await step(trace, { name: target, code: program.events[target] }, input, undefined, observer);
  if (observer) return null;
  if (validEvent(target, value)) return value;
  return invalidReturn(target, trace);
}
/** Attach a contract error without discarding the draft console output. */
function invalidReturn(target, trace) {
  const error =
    target === 'reply.prepared' ? 'Return nonempty reply text.' : 'Return { reply: "…" } or { context: "…" }.';
  Object.assign(trace[trace.length - 1], { status: 'failed', error });
  return invalid(error);
}
/** Accept only the output that the lifecycle event can consume. */
function validEvent(target, value) {
  if (target === 'reply.prepared' && typeof value === 'string' && value.trim()) return true;
  if (target === 'message.received' && object(value) && Object.keys(value).length === 1) {
    if (typeof value.reply === 'string' && value.reply.trim()) return true;
    if (typeof value.context === 'string') return true;
  }
  return false;
}
/** Generate portable function declarations: named strings, or an http tool's own types; never an input Oya fills. */
export const modelTools = (program) =>
  program.tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: parametersOf(t, program.tools) },
  }));
/** A function's or workflow's inputs are required strings; an http tool's carry their type and may be optional. */
function parametersOf(tool, tools) {
  if (tool.kind !== 'http') return parameters(requiredInputs(tool, tools).map((name) => ({ name, type: 'string' })));
  return parameters(modelInputs(tool));
}
/** One parameter offered to the model. */
interface ParameterSpec {
  /** The argument's name. */
  name: string;
  /** Its JSON type. */
  type: string;
  /** Whether the model may leave it out. */
  optional?: boolean;
}
/** Share the named input contract across model providers. */
const parameters = (specs: ParameterSpec[]) => ({
  type: 'object',
  properties: Object.fromEntries(specs.map((s) => [s.name, { type: s.type }])),
  required: specs.filter((s) => !s.optional).map((s) => s.name),
  additionalProperties: false,
});
