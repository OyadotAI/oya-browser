/** Execute guest JavaScript only in WebAssembly on a disposable worker, with no host callbacks. */
import { parentPort, workerData } from 'node:worker_threads';
import variant from '@jitl/quickjs-wasmfile-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import { PROGRAM_LIMIT as limit } from './constants.ts';

/** Encode the builder's source as a string so only QuickJS parses or executes it. */
function compiled({ code, hasData }) {
  const params = hasData ? '"input","console","data",' : '"input","console",';
  return 'Function(' + params + JSON.stringify('"use strict";\n' + code) + ')';
}
/** The model arguments and any attached data, parsed inside the guest before the builder's clock starts. */
const argsExpression = ({ input, data, hasData }) =>
  '[' + guestJson(input) + (hasData ? ', ' + guestJson(data) : '') + ']';
/** Parse attached data inside the isolated guest, separately from code and model arguments. */
const guestJson = (value) => 'JSON.parse(' + JSON.stringify(JSON.stringify(value)) + ')';
/** A guest function of the loaded arguments that serializes outputs before they cross its memory boundary. */
function caller(item) {
  const log = item.capture ? recorder : '() => {}';
  return `((args) => { const logs = [], encode = JSON.stringify; const log = ${log};
    try { const value = ${compiled(item)}(args[0], Object.freeze({log, info: log, warn: log, error: log, debug: log})${item.hasData ? ', args[1]' : ''});
    if (value && typeof value.then === 'function') throw Error();
    const output = ${item.observer ? 'null' : 'encode(value)'};
    if (output && output.length > ${limit.output}) throw Error();
    return encode({ output, logs }); } catch {return encode({failed:true,logs});} })`;
}
/** Format a bounded number of preview lines entirely inside the guest realm. */
const recorder = `(...args) => {
  if (logs.length >= ${limit.logLines}) return;
  const line = args.map(v => typeof v === 'string' ? v : (encode(v) ?? String(v))).join(' ');
  logs.push(line.slice(0, ${limit.logChars}));
}`;
/** What every guest failure is called, so no guest detail reaches the host. */
const FAILED = 'JavaScript failed or exceeded its execution limit.';
/** Apply guest limits before any builder code is parsed; `clock.until` is moved as each phase starts. */
function runtime(module) {
  const rt = module.newRuntime();
  const clock = { until: Date.now() + limit.time };
  rt.setMemoryLimit(limit.memory);
  rt.setMaxStackSize(limit.stack);
  rt.setInterruptHandler(() => Date.now() >= clock.until);
  return { rt, clock };
}
/** A guest value kept as a handle, or the constant failure when evaluating it threw. */
function handle(result) {
  if (!result.error) return result.value;
  result.error.dispose();
  throw Error(FAILED);
}
/**
 * Load the arguments under their own budget, then give the builder's code its full time: parsing a large
 * attachment used to spend most of the function's budget before its first line ran.
 */
function call(vm, clock, item) {
  clock.until = Date.now() + limit.load;
  const args = handle(vm.evalCode(argsExpression(item), 'arguments.js', { type: 'global' }));
  try {
    return callWith(vm, clock, item, args);
  } finally {
    args.dispose();
  }
}
/** Start the builder's clock only once its function exists and its arguments are in guest memory. */
function callWith(vm, clock, item, args) {
  const fn = handle(vm.evalCode(caller(item), 'assistant.js', { type: 'global' }));
  try {
    clock.until = Date.now() + limit.time;
    return readResult(vm, vm.callFunction(fn, vm.undefined, args));
  } finally {
    fn.dispose();
  }
}
/** Never dump arbitrary guest objects or exception properties into the Node process. */
function readResult(vm, result) {
  if (result.error) {
    result.error.dispose();
    throw Error(FAILED);
  }
  return result.value.consume((handle) => boundedString(vm, handle));
}
/** Avoid converting a guest value to a host string before verifying its size. */
function boundedString(vm, handle) {
  if (vm.typeof(handle) !== 'string') throw Error('Return a bounded JSON value.');
  const length = vm.getProp(handle, 'length').consume((size) => vm.getNumber(size));
  if (length > limit.envelope) throw Error('Return a bounded JSON value.');
  return JSON.parse(vm.getString(handle));
}
/** A fresh context per step prevents information crossing functions or tenants. */
function evaluate(module, item) {
  const { rt, clock } = runtime(module);
  const vm = rt.newContext();
  try {
    return evaluateBody(vm, clock, item);
  } finally {
    vm.dispose();
    rt.dispose();
  }
}
/** Execute the body while both QuickJS handles are owned by their consume scopes. */
function evaluateBody(vm, clock, item) {
  if (item.compile) return compiles(vm, item);
  const result = call(vm, clock, item);
  const logs = item.capture ? consoleLines(result.logs) : [];
  if (result.failed) return failedItem(item, logs);
  const output = unpackOutput(item, result);
  return Object.hasOwn(item, 'capture') ? { output, logs } : output;
}
/** A draft compiles when QuickJS accepts its source; nothing is run. */
function compiles(vm, item) {
  readResult(vm, vm.evalCode(compiled(item) + ' && "true"', 'assistant.js', { type: 'global' }));
  return true;
}
/** Transport only the constant error category and validated sample lines. */
function failedItem(item, logs) {
  if (Object.hasOwn(item, 'capture')) return { error: FAILED, logs };
  throw Error(FAILED);
}
/** Validate the guest envelope independently before parsing the embedded output. */
function unpackOutput(item, result) {
  if (item.observer || (item.event && result.output === undefined)) return null;
  if (typeof result.output !== 'string' || result.output.length > limit.output)
    throw Error('Return a bounded JSON value.');
  return JSON.parse(result.output);
}
/** Apply host limits even if guest code has modified built-in serializers. */
function consoleLines(lines) {
  if (!Array.isArray(lines)) return [];
  return lines
    .slice(0, limit.logLines)
    .filter((s) => typeof s === 'string')
    .map((s) => s.slice(0, limit.logChars));
}

try {
  const wasm = await newQuickJSWASMModuleFromVariant(
    variant as unknown as Parameters<typeof newQuickJSWASMModuleFromVariant>[0],
  );
  parentPort.postMessage({ values: workerData.map((item) => evaluate(wasm, item)) });
} catch (error) {
  parentPort.postMessage({
    error:
      error.message === 'Return a bounded JSON value.'
        ? error.message
        : 'JavaScript failed or exceeded its execution limit.',
  });
}
