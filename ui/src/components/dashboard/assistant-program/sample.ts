/** Build runnable examples and explain invalid arguments before a draft test reaches the server. */
import type { Tool } from './definitions';
const examples = new Map([
  ['name', 'Sam'],
  ['home', 'Flat 2'],
  ['address', '10 High Street'],
]);
/** Example values by declared type: a test of a typed input starts from a value of that type. */
const typedExamples: Record<string, unknown> = { integer: 1, number: 1, boolean: true };
/** Supply illustrative values for declared arguments while the user edits the definition. */
export function toolSample(inputs: string[], tool?: Tool) {
  return Object.fromEntries(inputs.filter(Boolean).map((key) => [key, example(key, tool)]));
}
/** One argument's example: by its declared type when it has one, else by its name. */
function example(key: string, tool?: Tool) {
  const declared = tool?.inputs.find((i) => typeof i !== 'string' && i.name === key);
  const type = typeof declared === 'object' ? declared.type : undefined;
  if (type && Object.hasOwn(typedExamples, type)) return typedExamples[type];
  return examples.get(key) ?? 'Example ' + key;
}
const toolSyntax = 'Enter values for the tool’s inputs as a JSON object. Use double quotes around field names.';
const eventSyntax = 'Enter valid JSON. Use double quotes around field names.';
/** Parse editable JSON with separate feedback for syntax, object shape and missing keys. */
export function parseSample(text: string, kind: string, expected: object, fields?: Map<string, string[]>) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: kind === 'tool' ? toolSyntax : eventSyntax };
  }
  return kind === 'tool' ? toolArguments(value, expected, fields) : { value };
}
/** Tools require every named argument but accept additional JSON properties. */
function toolArguments(value: unknown, expected: object, fields?: Map<string, string[]>) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { error: 'Enter a JSON object with the tool’s input fields.' };
  const missing = Object.keys(expected).filter((key) => !Object.hasOwn(value, key));
  if (missing.length) return { error: missing.map((key) => missingField(key, fields?.get(key))).join(' ') };
  return { value };
}
/** Send builders to the original-input step that consumes each missing field. */
function missingField(key: string, steps?: string[]) {
  return steps?.length
    ? steps.join(', ') + ' requires ' + key + ' from Workflow input.'
    : 'Add the missing input field ' + key + '.';
}
