/** Editable definitions and the welcome example copied into a builder's draft. */
export interface Step {
  /** Existing function to invoke. */ tool: string;
  /** Value supplied to this step. */ from: 'input' | 'previous' | number;
}
/** Contract for a function or workflow offered to the model. */ export interface Tool {
  /** Model-visible identifier. */ name: string;
  /** When the model should pick it. */ description: string;
  /** Required named arguments. */ inputs: string[];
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
