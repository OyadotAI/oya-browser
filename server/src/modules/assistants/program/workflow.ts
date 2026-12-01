/** Resolve the public inputs and prior results used by a linear workflow. */
/** Reuse the named function contract even for definitions saved before explicit step references. */
export function requiredInputs(tool, tools): string[] {
  const names = new Set<string>(tool.inputs);
  for (const step of tool.steps || []) {
    if (step.from !== 'input') continue;
    const fn = tools.find((entry) => entry.name === step.tool);
    for (const name of fn?.inputs || []) names.add(name);
  }
  return [...names];
}
/** An explicit reference can address only an already completed step. */
export const priorStep = (from, index) => Number.isInteger(from) && from > 0 && from <= index;
/** The input source label in a failure identifies the producer to change. */
export function sourceLabel(steps, index) {
  const from = steps[index].from;
  if (from === 'input') return 'Workflow input';
  const position = from === 'previous' ? index : from;
  return 'step ' + position + ' · ' + steps[position - 1].tool;
}
