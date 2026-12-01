/** browser_eval returns plain JSON: undefined reads as null, and what cannot be JSON says where it is. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { debugJsonReplacer, serializeDebugValue } from '../../../src/preload/debug-json.ts';
const run = (value: unknown) => serializeDebugValue(value, debugJsonReplacer);
test('undefined becomes null at the top level and at every depth', () => {
  assert.equal(run(undefined), 'null');
  assert.equal(run({ runs: undefined, error: undefined }), '{"runs":null,"error":null}');
  assert.equal(run([1, undefined, { a: [undefined] }]), '[1,null,{"a":[null]}]');
});
test('a function, symbol or bigint is refused, naming the key and the type', () => {
  assert.throws(() => run({ onDone: () => 1 }), /Unsupported JSON value: a function at "onDone"/);
  assert.throws(() => run({ n: 1n }), /a bigint at "n"/);
  assert.throws(() => run(Symbol('s')), /Unsupported JSON value: a symbol\./);
});
test('nonfinite numbers, DOM nodes and promises are still refused with their key', () => {
  assert.throws(() => run({ ratio: Infinity }), /Nonfinite JSON number at "ratio"/);
  assert.throws(() => run({ el: { nodeType: 1 } }), /DOM nodes are not JSON at "el"/);
  assert.throws(() => run({ p: Promise.resolve(1) }), /Promise results are unsupported at "p"/);
});
