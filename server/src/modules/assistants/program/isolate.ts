/** Execute guest JavaScript only in WebAssembly on a disposable worker, with no host callbacks. */
import { parentPort, workerData } from 'node:worker_threads';
import variant from '@jitl/quickjs-wasmfile-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import { PROGRAM_LIMIT as limit } from './constants.ts';

/** Encode source and data as strings so only QuickJS parses or executes the builder's function. */
function expression({ code, input, compile, capture, observer, data, hasData }) {
  const params = hasData ? '"input","console","data",' : '"input","console",';
  const fn = 'Function(' + params + JSON.stringify('"use strict";\n' + code) + ')';
  if (compile) return fn + ' && "true"';
  const args = guestJson(input);
  const extra = hasData ? ', ' + guestJson(data) : '';
  const log = capture ? recorder : '() => {}';
  return invocation(fn, args, log, observer, extra);
}
/** Parse attached data inside the isolated guest, separately from code and model arguments. */
const guestJson = (value) => 'JSON.parse(' + JSON.stringify(JSON.stringify(value)) + ')';
/** Serialize outputs in the guest before crossing its memory boundary. */
function invocation(fn, data, log, observer, extra) {
  return `(() => { const logs = [], encode = JSON.stringify; const log = ${log};
    try { const value = ${fn}(${data}, Object.freeze({log, info: log, warn: log, error: log, debug: log})${extra});
    if (value && typeof value.then === 'function') throw Error();
    const output = ${observer ? 'null' : 'encode(value)'};
    if (output && output.length > ${limit.output}) throw Error();
    return encode({ output, logs }); } catch {return encode({failed:true,logs});} })()`;
}
/** Format a bounded number of preview lines entirely inside the guest realm. */
const recorder = `(...args) => {
  if (logs.length >= ${limit.logLines}) return;
  const line = args.map(v => typeof v === 'string' ? v : (encode(v) ?? String(v))).join(' ');
  logs.push(line.slice(0, ${limit.logChars}));
}`;
/** Apply guest limits before any builder code is parsed. */
function runtime(module) {
  const rt = module.newRuntime();
  const until = Date.now() + limit.time;
  rt.setMemoryLimit(limit.memory);
  rt.setMaxStackSize(limit.stack);
  rt.setInterruptHandler(() => Date.now() >= until);
  return rt;
}
/** Never dump arbitrary guest objects or exception properties into the Node process. */
function readResult(vm, result) {
  if (result.error) {
    result.error.dispose();
    throw Error('JavaScript failed or exceeded its execution limit.');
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
  const rt = runtime(module);
  const vm = rt.newContext();
  try {
    return evaluateBody(vm, item);
  } finally {
    vm.dispose();
    rt.dispose();
  }
}
/** Execute the body while both QuickJS handles are owned by their consume scopes. */
function evaluateBody(vm, item) {
  const code = expression(item);
  const result = readResult(vm, vm.evalCode(code, 'assistant.js', { type: 'global' }));
  if (item.compile) return true;
  const logs = item.capture ? consoleLines(result.logs) : [];
  if (result.failed) return failedItem(item, logs);
  const output = unpackOutput(item, result);
  return Object.hasOwn(item, 'capture') ? { output, logs } : output;
}
/** Transport only the constant error category and validated sample lines. */
function failedItem(item, logs) {
  const error = 'JavaScript failed or exceeded its execution limit.';
  if (Object.hasOwn(item, 'capture')) return { error, logs };
  throw Error(error);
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
