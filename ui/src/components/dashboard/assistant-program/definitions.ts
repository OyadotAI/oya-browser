/** Editable definitions and the welcome example copied into a builder's draft. */
export interface Step {
  /** Existing function to invoke. */ tool: string;
  /** Value supplied to this step. */ from: 'input' | 'previous' | number;
}
/** An http tool input saved as an object: only the fields that differ from a required string. */
export interface InputObject {
  /** The name the model sees and the API receives. */ name: string;
  /** Its JSON type, when not a string. */ type?: 'string' | 'integer' | 'number' | 'boolean';
  /** Present when the model may leave it out. */ optional?: true;
  /** Present when Oya fills it with the message id. */ from?: 'message';
}
/** A required string's name, or an http tool input's full contract. */ export type Input = string | InputObject;
/** The input's name, whichever form it is saved in. */
export const inputName = (i: Input) => (typeof i === 'string' ? i : i.name);
/** How the console names an input: its type when not text, whether it is optional, and whether Oya fills it. */
export function inputLabel(i: Input) {
  if (typeof i === 'string') return i;
  if (i.from) return i.name + ' (set by Oya: message id)';
  const notes = [i.type && i.type !== 'string' ? i.type : '', i.optional ? 'optional' : ''].filter(Boolean);
  return notes.length ? i.name + ' (' + notes.join(', ') + ')' : i.name;
}
/** The inputs a test must give: required ones the model sets, not optional ones and not those Oya fills. */
export const requiredInputs = (tool: Tool) =>
  tool.inputs
    .filter((i) => typeof i === 'string' || (!i.optional && !i.from))
    .map(inputName)
    .filter(Boolean);
/** Contract for a function or workflow offered to the model. */ export interface Tool {
  /** Model-visible identifier. */ name: string;
  /** When the model should pick it. */ description: string;
  /** Named arguments; an http tool's may be typed, optional or filled by Oya. */ inputs: Input[];
  /** Selects how this tool executes; an http tool is edited through the API only. */ kind:
    'function' | 'workflow' | 'http';
  /** GET or POST, for an http tool. */ method?: 'GET' | 'POST';
  /** Path under the assistant's API, with {input} placeholders, for an http tool. */ path?: string;
  /** Synchronous function body. */ code?: string;
  /** Optional attached JSON preserved when the builder edits a saved function. */ data?: unknown;
  /** Ordered calls to other functions. */ steps?: Step[];
}
/** Assistant-owned event handlers and tool definitions. */ export interface Program {
  /** Event-specific JavaScript bodies. */ events: Record<string, string>;
  /** Named model tools. */ tools: Tool[];
}
/** Stored version travels with each write. */
export interface Saved {
  /** Discoverable contracts from this server version. */ eventCatalog?: EventContract[];
  /** Saved version required for a conditional write. */ revision: number;
  /** Assistant-owned events and callable tools. */ program: Program;
  /** Whether an API key is set, so http tools can call out. */ apiReady?: boolean;
  /** Whether the caller is a project administrator, who alone can change or test http tools. */ administrator?: boolean;
}
/** Authoring metadata shared by the picker, example and isolated test. */
export interface EventContract {
  /** Stable runtime identifier. */ name: string;
  /** Human-readable event name. */ label: string;
  /** Stage used to organize the picker. */ group: string;
  /** Runtime boundary that emits the event. */ when: string;
  /** Expected return value. */ help: string;
  /** Initial function body. */ code: string;
  /** Safe example payload. */ sample: object;
}
/** An editable two-step welcome workflow and its functions. */ export const WELCOME: Tool[] = [
  {
    kind: 'function',
    name: 'greet_contact',
    description: 'Greet a contact by name.',
    inputs: ['name'],
    code: "return { greeting: 'Hi ' + input.name + '!' };",
  },
  {
    kind: 'function',
    name: 'offer_help',
    description: 'Add a question to a greeting.',
    inputs: ['greeting'],
    code: "return input.greeting + ' What would you like to do today?';",
  },
  {
    kind: 'workflow',
    name: 'welcome',
    description: 'Welcome a new contact by name and offer help.',
    inputs: ['name'],
    steps: [
      { tool: 'greet_contact', from: 'input' },
      { tool: 'offer_help', from: 'previous' },
    ],
  },
];
