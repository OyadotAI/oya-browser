/** What browser_eval may return: plain JSON, checked in the page. Both functions are serialized with
 *  `toString()` and run in the page world, so they must stay self-contained: no imports, no helpers. */
/**
 * This serialized callback checks every JSON nesting level. `undefined` becomes `null` rather than
 * failing: an unset global (`{error: window.__lastError}`) or a call that returns nothing is the
 * commonest eval there is, and refusing the whole result over it told an agent nothing it could act
 * on. What cannot become JSON is still refused, naming the key and the type so the expression can
 * be fixed in one step.
 */
export function debugJsonReplacer(key: string, item: unknown): unknown {
  const at = key ? ` at "${key}"` : '';
  if (item === undefined) return null;
  if (['function', 'symbol', 'bigint'].includes(typeof item))
    throw Error(`Unsupported JSON value: a ${typeof item}${at}. Return plain data, or String(value).`);
  if (typeof item === 'number' && !Number.isFinite(item)) throw Error(`Nonfinite JSON number${at}`);
  if (item && typeof item === 'object' && 'nodeType' in item)
    throw Error(`DOM nodes are not JSON${at}; return their properties`);
  if (item && typeof (item as Promise<unknown>).then === 'function')
    throw Error(`Promise results are unsupported${at}; return synchronous JSON.`);
  return item;
}
/** This function and its callback are serialized into the page before invocation. */
export function serializeDebugValue(value: unknown, replacer: typeof debugJsonReplacer): string {
  return JSON.stringify(value === undefined ? null : value, replacer);
}
