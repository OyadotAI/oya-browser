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
  /** Named string arguments. */ inputs: string[];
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
        /** Selects the execution contract. */ kind: 'workflow';
        /** Ordered function calls in this workflow. */ steps: {
          /** Named function or workflow selected for execution. */ tool: string;
          /** Select original arguments, the previous result, or a one-based index of an earlier step. */ from:
            'input' | 'previous' | number;
        }[];
      }
  );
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
}
/** Results are visible only to the project running this explicit draft test. */
export interface ProgramPreview {
  /** Whether the sample completed successfully. */ ok: boolean;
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
