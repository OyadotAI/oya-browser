/** Typed authoring contracts for an assistant's event functions and callable tools. */
export type AssistantEvent =
  | 'contact.first_seen'
  | 'turn.started'
  | 'message.received'
  | 'reply.prepared'
  | 'turn.completed'
  | 'turn.failed'
  | 'model.started'
  | 'model.succeeded'
  | 'model.failed'
  | 'browser.started'
  | 'browser.succeeded'
  | 'browser.failed'
  | 'tool.started'
  | 'tool.succeeded'
  | 'tool.failed'
  | 'workflow.started'
  | 'workflow.succeeded'
  | 'workflow.failed'
  | 'workflow.step.started'
  | 'workflow.step.succeeded'
  | 'workflow.step.failed'
  | 'whatsapp.connected'
  | 'whatsapp.disconnected'
  | 'whatsapp.reply.queued'
  | 'whatsapp.reply.submitted'
  | 'whatsapp.delivery.uncertain';
/** Required fields shared by functions and workflows offered to the model. */
interface ToolDefinition {
  /** Stable model-facing identifier. */ name: string;
  /** When to call this tool. */ description: string;
  /** Named arguments: plain names, or for an http tool also input objects. */ inputs: (string | AssistantToolInput)[];
}
/** A synchronous JavaScript body or an ordered sequence of named functions. */
export type AssistantTool = ToolDefinition &
  (
    | {
        /** Selects the execution contract. */ kind: 'function';
        /** Optional JSON reference data supplied only to this function as the data argument. */ data?: unknown;
        /** Synchronous JavaScript body evaluated in isolation. */ code: string;
      }
    | {
        /** Selects the execution contract: one call to the assistant's API connection. */ kind: 'http';
        /** GET sends the other inputs as a query; POST sends them as a JSON body. */ method: 'GET' | 'POST';
        /** Path under the connection's base URL; each {input} is filled with that input, encoded. */ path: string;
      }
    | {
        /** Selects the execution contract. */ kind: 'workflow';
        /** Ordered function calls in this workflow. */ steps: {
          /** Named function or workflow selected for execution. */ tool: string;
          /** Select original arguments, the previous result, or a one-based index of an earlier step. */ from:
            'input' | 'previous' | number;
        }[];
      }
  );
/** One http tool input as an object. */
export interface AssistantToolInput {
  /** The name the model sees and the API receives (lowerCamel allowed). */ name: string;
  /** Its JSON type; text when left out. */ type?: 'string' | 'integer' | 'number' | 'boolean';
  /** The model may leave it out; it is then not sent. */ optional?: true;
  /**
   * Filled by Oya with an opaque id of the message the turn answers; never offered to the model, and
   * only given for a verified sender (whatsapp, or a signed webhook); elsewhere the tool is refused. It
   * is a reference, not proof of what the member said: check it against the message text and allow
   * one action per id.
   */
  from?: 'message';
}
/** Self-contained program saved independently of the persona and device. */
export interface AssistantProgram {
  /** JavaScript handlers keyed by lifecycle event. */ events: Partial<Record<AssistantEvent, string>>;
  /** Definitions offered to the model. */ tools: AssistantTool[];
}
/** Compare-and-swap revision used to protect concurrent edits. */
export interface AssistantProgramRevision {
  /** Discoverable event contracts with safe sample payloads. */ eventCatalog?: {
    /** Stable runtime event identifier. */ name: AssistantEvent;
    /** Picker label for this event. */ label: string;
    /** Lifecycle stage shown in the picker. */ group: string;
    /** Boundary that dispatches the event. */ when: string;
    /** Example JSON payload for a draft test. */ sample: object;
    /** Return contract enforced at runtime. */ help: string;
    /** Suggested JavaScript function body. */ code: string;
  }[];
  /** Assistant-owned events and callable tools. */ program: AssistantProgram;
  /** Saved version required for a conditional write. */ revision: number;
  /** Whether an API key is set, so http tools can call out. Read-only. */ apiReady?: boolean;
  /** Whether the caller is a project administrator; only an administrator may add, change or remove http tools (403 otherwise) or test them with the key. Read-only. */
  administrator?: boolean;
}
/**
 * The one API an assistant's http tools call. Only an administrator may read or set it. The key is
 * write-only: reads report `hasSecret`, and setting a new base URL without a key drops the old one.
 * Every call also carries `x-oya-channel` (whatsapp, sdk, webhook, test or preview). Only a
 * `whatsapp` contact is verified (by WhatsApp); an `sdk` or `webhook` contact is whatever your own
 * server sent; `test` sends none and `preview` sends one only when an administrator names it. The
 * model chooses tool inputs, so your API, not Oya, must check what that contact may do.
 */
export interface AssistantApiConnection {
  /** The https address tool paths are appended to. Private and internal addresses are refused. */ baseUrl: string;
  /** Header that carries the contact (verified only on the whatsapp channel), or null. */
  contactHeader?: string | null;
}
/** What is sent to set the connection. */
export interface AssistantApiConnectionInput extends AssistantApiConnection {
  /** Bearer key sent with every call; omit to keep it for the same base URL, null to clear it. */
  secret?: string | null;
}
/** What a read returns: never the key. */
export interface AssistantApiConnectionView extends AssistantApiConnection {
  /** Whether a key is set. */ hasSecret: boolean;
}
/** Results are visible only to the project running this explicit draft test. */
export interface ProgramPreview {
  /** Whether the sample completed successfully. */ ok: boolean;
  /** True when the test called the assistant's real API (an http tool). */ live?: boolean;
  /** Says that a real request was made, beside `live`. */ note?: string;
  /** JSON value returned by execution. */ output?: unknown;
  /** Builder-facing failure detail when execution fails. */ error?: string;
  /** Steps observed during this execution. */ trace: {
    /** Display or callable name used to identify this entry. */ name: string;
    /** Lines printed by this step during an explicit draft test. */ logs?: string[];
    /** Outcome recorded for this step. */ status: 'completed' | 'failed' | 'skipped' | 'handler failed';
    /** Workflow owning an execution step. */ workflow?: string;
    /** One-based step position. */ step?: number;
    /** Function implementing this step. */ tool?: string;
    /** Safe failure category. */ reason?: string;
    /** Bounded sample arguments seen by this step during a draft test. */ input?: unknown;
    /** JSON value returned by execution. */ output?: unknown;
    /** Builder-facing failure detail when execution fails. */ error?: string;
  }[];
}
