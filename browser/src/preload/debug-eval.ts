/** Explicit source executes only in the unprivileged page world, never the preload realm. */
import { contextBridge } from 'electron';
import { BROWSER_DEBUG as C } from '../shared/browser-debug.ts';
import { debugJsonReplacer, serializeDebugValue } from './debug-json.ts';
/** Parse without running, then fence payload declarations and early returns inside their own function. */
function debugEvaluationFunction(expression: unknown): () => string {
  if (
    typeof expression !== 'string' ||
    !expression.trim() ||
    new TextEncoder().encode(expression).length > C.MAX_EXPRESSION
  )
    throw Error('Invalid JavaScript expression');
  const body = `return(\n${expression}\n);`;
  new Function(body);
  return new Function(
    `return (${serializeDebugValue.toString()})((function(){${body}})(),${debugJsonReplacer.toString()});`,
  ) as () => string;
}
/** Result size is checked in the isolated world before parsing or returning structured data. */
export function debugEvaluate(expression: unknown): unknown {
  const text = contextBridge.executeInMainWorld({ func: debugEvaluationFunction(expression) });
  if (typeof text !== 'string' || new TextEncoder().encode(text).length > C.MAX_JSON)
    throw Error('The JSON result exceeded 64 KiB. The expression ran.');
  return JSON.parse(text);
}
