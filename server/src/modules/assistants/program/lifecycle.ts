/** Dispatch sandboxed observers without allowing them to change the operation they observe. */
import { PROGRAM_LIMIT as limit } from './constants.ts';
import { observing } from './capacity.ts';
import { sandbox } from './sandbox.ts';
/** Per-turn observation limits and trace visibility. */
interface TraceOptions {
  /** Capture draft-only console output. */ preview: boolean;
  /** Include all executed operations on a private test receipt. */ record: boolean;
  /** Maximum observations remaining in this turn. */ remaining: number;
}
const traces = new WeakMap<object, TraceOptions>();
/** A single budget and visibility policy follows every nested call within this turn. */
export function runtimeTrace(record = false, preview = false) {
  const trace = [];
  traces.set(trace, { record, preview, remaining: limit.observations });
  return trace;
}
/** Console data is available only to an explicit draft preview. */
export const previewing = (trace) => traces.get(trace)?.preview === true;
/** Capture only bounded allowlisted operation metadata for a real tester receipt. */
export async function observe(program, name, input, trace, signal?: AbortSignal) {
  const state = traces.get(trace);
  if (!program.events[name] && !state?.record) return;
  if (state && state.remaining-- <= 0) return;
  const entry = traceEntry(name, input);
  trace.push(entry);
  if (program.events[name]) await runObserver(program.events[name], input, entry, signal, state?.preview === true);
}
/** Only workflow identifiers and safe failure categories reach the tester. */
function traceEntry(name, input) {
  return {
    name,
    status: name.endsWith('.failed') ? 'failed' : 'completed',
    ...(input.workflow && { workflow: input.workflow }),
    ...(input.step && { step: input.step }),
    ...(input.tool && { tool: input.tool }),
    ...(input.reason && { reason: input.reason }),
  };
}
/** An observer has its own short deadline within the caller's budget. */
async function runObserver(code, input, entry, signal, capture) {
  const deadline = observerDeadline(signal);
  try {
    const [result] = await observing(deadline, () => sandbox([{ code, input, observer: true, capture }], deadline));
    if (result.logs?.length) entry.logs = result.logs;
    if (result.error) entry.status = 'handler failed';
  } catch {
    entry.status = 'handler failed';
  }
}
/** Inherit cancellation without allowing an observer to occupy a slot for the entire turn. */
function observerDeadline(signal) {
  const timeout = AbortSignal.timeout(limit.observerTime);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
/** Report only an operation that actually started; observer failures never replace its outcome. */
export async function during(program, kind, input, trace, signal, work) {
  await observe(program, kind + '.started', input, trace, signal);
  const result = await attempt(signal, work).catch((error) => failed(program, kind, input, trace, signal, error));
  await observe(program, kind + '.succeeded', input, trace, signal);
  return result;
}
/** Fence a late continuation before allocating a browser or contacting a provider. */
async function attempt(signal, work) {
  signal?.throwIfAborted();
  return work();
}
/** Preserve the real operation error when observing its failure. */
async function failed(program, kind, input, trace, signal, error): Promise<never> {
  await observe(program, kind + '.failed', { ...input, reason: 'Operation failed' }, trace, signal);
  throw error;
}
