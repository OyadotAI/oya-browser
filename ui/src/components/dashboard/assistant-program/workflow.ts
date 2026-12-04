/** Calculate argument requirements and keep explicit result references attached to their producer. */
import { requiredInputs, type Step, type Tool } from './definitions';
/** Columns in the tester are derived from exactly the steps that consume workflow input. */
export function workflowInputs(tool: Tool, tools: Tool[]) {
  const fields = new Map<string, string[]>(requiredInputs(tool).map((key) => [key, []]));
  for (const [index, step] of (tool.steps || []).entries()) {
    if (step.from !== 'input') continue;
    const fn = tools.find((entry) => entry.kind === 'function' && entry.name === step.tool);
    for (const key of fn ? requiredInputs(fn) : [])
      fields.set(key, [...(fields.get(key) || []), 'Step ' + (index + 1) + ' · ' + step.tool]);
  }
  return fields;
}
/** A missing producer or a forward reference has to be repaired before saving. */
export const brokenSource = (s: Step, index: number) => typeof s.from === 'number' && (s.from < 1 || s.from > index);
/** Apply a new ordering by original positions, so repeated calls to the same function remain distinct. */
export function reorder(steps: Step[], order: number[]): Step[] {
  return order.map((old, i) => {
    const s = steps[old];
    if (typeof s.from === 'number') return { ...s, from: order.indexOf(s.from - 1) + 1 };
    return i === 0 && s.from === 'previous' ? { ...s, from: 'input' } : s;
  });
}
