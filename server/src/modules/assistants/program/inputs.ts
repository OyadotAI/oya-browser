/**
 * The inputs of an http tool. A bare name is a required string, as before, so saved programs read the
 * same. An object can give the API's own camelCase name, a JSON type, mark the input optional, or say
 * Oya fills it from the turn's message id. Only the inputs the model may set are offered to it; a
 * message-filled input is set by Oya after the model has answered, so the model can never supply it.
 * It is a reference to the message the turn answers, offered only on channels whose sender Oya
 * verified; it is not proof of what the message said. The API should check it against the message
 * text, and take one action per id.
 */
import { HttpError } from '../../../platform/errors.ts';
import { Status } from '../../../platform/http-status.ts';

/** An input saved as an object: only the fields that differ from a required string. */
interface InputObject {
  /** The name the model sees and the API receives. */
  name: string;
  /** Its JSON type, when not a string. */
  type?: InputType;
  /** Present when the model may leave it out. */
  optional?: true;
  /** Present when Oya fills it. */
  from?: 'message';
}
/** An input as saved: a required string's name, or its full contract. */
export type Input = string | InputObject;
/** The JSON types an input can declare. */
type InputType = 'string' | 'integer' | 'number' | 'boolean';
/** An input with every default spelled out. */
export interface InputSpec {
  /** The name the model sees and the API receives. */
  name: string;
  /** Its JSON type. */
  type: InputType;
  /** Whether the model may leave it out. */
  optional: boolean;
  /** Set when Oya fills it, never the model. */
  from?: 'message';
}

/** How each type is checked, and how the model is told what it got wrong. A string input also takes a number or boolean, sent as text. */
const TYPES: Record<InputType, TypeRule> = {
  string: { test: (v) => ['string', 'number', 'boolean'].includes(typeof v), word: 'text' },
  integer: { test: (v) => Number.isInteger(v), word: 'a whole number' },
  number: { test: (v) => typeof v === 'number' && Number.isFinite(v), word: 'a number' },
  boolean: { test: (v) => typeof v === 'boolean', word: 'true or false' },
};
/** How one type is checked and named. */
interface TypeRule {
  /** Whether a value is of this type. */
  test: (v: unknown) => boolean;
  /** The type in the words the model is told. */
  word: string;
}
/** The fields an input object may have. */
const FIELDS = ['name', 'type', 'optional', 'from'];

/** A refused definition or call, in words the builder or the model can act on. */
function bad(reason: string): never {
  throw new HttpError(Status.BAD_REQUEST, reason);
}

/** The input's name, whichever form it is saved in. */
export const inputName = (i: Input): string => (typeof i === 'string' ? i : i.name);

/** The input with its defaults filled in. */
export function spec(i: Input): InputSpec {
  if (typeof i === 'string') return { name: i, type: 'string', optional: false };
  return { name: i.name, type: i.type ?? 'string', optional: i.optional === true, ...(i.from && { from: i.from }) };
}

/**
 * Check one saved input of an http tool and store it in one fixed shape: a bare name stays a bare
 * name, and an object keeps only the fields that differ from a required string, in a fixed order, so
 * an unchanged tool saves byte-identical. `named` checks the name.
 */
export function httpInput(v, tool: string, index: number, named: (v, label: string) => string): Input {
  const label = tool + ' input ' + (index + 1);
  if (typeof v === 'string') return named(v, label);
  if (v === null || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some((k) => !FIELDS.includes(k)))
    bad(label + ' must be a name or { name, type, optional, from }.');
  checkFields(v, label);
  return canonical(named(v.name, label), v);
}

/** An input object in its one stored shape: the name, then only fields that differ from a required string. */
const canonical = (name: string, v): Input => ({
  name,
  ...(v.type && v.type !== 'string' && { type: v.type }),
  ...(v.optional && { optional: true }),
  ...(v.from && { from: v.from }),
});

/** The type, optional flag and source of one input object. */
function checkFields(v, label: string) {
  if (v.type !== undefined && !Object.hasOwn(TYPES, v.type))
    bad(label + ' type must be string, integer, number or boolean.');
  if (v.from !== undefined && v.from !== 'message') bad(label + " can only be filled from 'message'.");
  if (v.optional !== undefined && v.optional !== true) bad(label + ' optional must be true when given.');
  if (v.optional && v.from) bad(label + ' cannot be both optional and filled by Oya.');
  if (v.type && v.from) bad(label + ' is filled by Oya with text, so it takes no type.');
}

/** The inputs the model may set: every input but those Oya fills. */
export const modelInputs = (tool): InputSpec[] => tool.inputs.map(spec).filter((s) => !s.from);

/** Whether the model gave a value for `name`; null counts as left out. */
const given = (input, name: string) => Object.hasOwn(input, name) && input[name] !== null && input[name] !== undefined;

/** Refuse the model's arguments before any request: not an object, a required input missing, or a wrong type. */
export function checkArgs(tool, input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) bad(tool.name + ' needs a JSON object.');
  const specs = modelInputs(tool);
  const missing = specs.filter((s) => !s.optional && !given(input, s.name)).map((s) => s.name);
  if (missing.length) bad(tool.name + ' needs ' + missing.join(', ') + '.');
  const wrong = specs.find((s) => given(input, s.name) && !TYPES[s.type].test(input[s.name]));
  if (wrong) bad(tool.name + ' needs ' + wrong.name + ' as ' + TYPES[wrong.type].word + '.');
}

/**
 * What the request sends: only the declared inputs the model gave (a string input as text), then the
 * message id under every input Oya fills, replacing anything the model said for that name. With no
 * message id (a channel whose sender Oya did not verify) such a tool is refused before any request.
 */
export function filled(tool, input, messageId: string | undefined) {
  const specs = tool.inputs.map(spec);
  if (!messageId && specs.some((s) => s.from)) bad(NEEDS_VERIFIED);
  const out: Record<string, unknown> = {};
  for (const s of specs) {
    if (s.from) out[s.name] = messageId;
    else if (given(input, s.name)) out[s.name] = s.type === 'string' ? String(input[s.name]) : input[s.name];
  }
  return out;
}
/** What the model reads when a tool needs a verified sender's message id and this turn has none. */
const NEEDS_VERIFIED = 'This tool only runs for a message from a verified sender, such as WhatsApp.';
