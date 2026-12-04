/** Author a named model function or a linear workflow using the assistant's own functions. */
import { ScriptField } from './script-field';
import { useRef } from 'react';
import { ArrowUp, ArrowDown, Plus, Trash2 } from 'lucide-react';
import { brokenSource, reorder } from './workflow';
import { inputLabel, inputName, type Step, type Tool } from './definitions';
/** State and callbacks supplied by the owning editor. */ interface Props {
  /** Lock the JavaScript field for viewing or while saving. */ readOnly: boolean;
  /** Public workflow arguments and their consuming steps. */ required: Map<string, string[]>;
  /** Named function or workflow selected for execution. */ tool: Tool;
  /** Names of functions eligible for workflow steps. */ functions: string[];
  /** Apply an edit to the owning draft. */ change: (tool: Tool) => void;
  /** Whether an API key is set, so an http tool can call out. */ apiReady?: boolean;
}
const field = 'field min-h-11 w-full min-w-0 px-3 py-2 text-base';
/** Move a single step without losing its selected input or function. */
function moved(steps: Step[], index: number, offset: number) {
  const copy = steps.map((_, i) => i);
  [copy[index], copy[index + offset]] = [copy[index + offset], copy[index]];
  return reorder(steps, copy);
}
/** A workflow runs named functions in order and stops at the first failure. */
function Steps({ tool, functions, change, required }: Props) {
  const steps = tool.steps || [];
  const save = (value: Step[]) => change({ ...tool, steps: value });
  const edit = (i: number, patch: Partial<Step>) => save(steps.map((s, j) => (i === j ? { ...s, ...patch } : s)));
  const list = useRef<HTMLOListElement>(null);
  const move = (i: number, offset: number) => {
    save(moved(steps, i, offset));
    requestAnimationFrame(() => list.current?.children[i + offset]?.querySelector('select')?.focus());
  };
  return (
    <section className="grid gap-3 border-t border-border pt-5">
      <Requirements fields={required} />
      <h4 className="font-semibold">Workflow steps</h4>
      <ol ref={list} className="grid divide-y divide-border rounded-lg border border-border bg-bg-sunken px-3 sm:px-4">
        {steps.map((_, i) => (
          <li key={i} className="grid min-w-0 gap-3 py-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">Step {i + 1}</span>
              <StepOrder steps={steps} i={i} save={save} move={(offset) => move(i, offset)} />
            </div>
            <StepInputs functions={functions} i={i} steps={steps} edit={edit} />
          </li>
        ))}
      </ol>
      {functions.length ? (
        <button
          type="button"
          className="btn-ghost h-11 justify-self-start"
          onClick={() => save([...steps, { tool: functions[0], from: steps.length ? 'previous' : 'input' }])}
        >
          <Plus size={16} aria-hidden /> Add step
        </button>
      ) : (
        <p>Create a JavaScript function to add a step.</p>
      )}
    </section>
  );
}
/** Show the values a caller supplies and the steps that read them. */
function Requirements({ fields }: { /** Required inputs in declaration order. */ fields: Map<string, string[]> }) {
  return (
    <section>
      <h4 className="font-semibold">Required workflow inputs</h4>
      {fields.size ? (
        <dl className="mt-2 grid gap-1">
          {[...fields].map(([key, uses]) => (
            <div key={key} className="flex flex-wrap items-baseline gap-x-3">
              <dt className="break-all font-mono text-sm">{key}</dt>
              <dd className="text-sm text-text-muted">{uses.join(', ') || 'Declared on workflow'}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="text-sm text-text-muted">No inputs required.</p>
      )}
    </section>
  );
}
/** Pair each workflow function with the source supplying its arguments. */
function StepInputs({
  functions,
  i,
  steps,
  edit,
}: {
  /** Named functions owned by this assistant. */ functions: string[];
  /** Zero-based position in this workflow. */ i: number;
  /** Workflow order used to label the preceding output. */ steps: Step[];
  /** Update the step in the current draft. */ edit: (index: number, patch: Partial<Step>) => void;
}) {
  const s = steps[i];
  return (
    <div className="grid min-w-0 gap-3 @xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <label className="grid min-w-0 gap-1 text-sm text-text-secondary">
        Function
        <select
          aria-label={'Function for step ' + (i + 1)}
          className={field}
          value={s.tool}
          onChange={(e) => edit(i, { tool: e.target.value })}
        >
          {functions.map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
      </label>
      <InputSource i={i} steps={steps} change={(from) => edit(i, { from })} />
    </div>
  );
}
/** Translate native option values to the stored step contract. */
const sourceValue = (value: string) => (value === 'previous' || value === 'input' ? value : Number(value));
/** Distinguish relative input from an explicitly selected producer. */
function InputSource({
  i,
  steps,
  change,
}: {
  /** Current step position. */ i: number;
  /** Workflow definitions in execution order. */ steps: Step[];
  /** Update this input source. */ change: (value: Step['from']) => void;
}) {
  const s = steps[i];
  return (
    <label className="grid min-w-0 gap-1 text-sm text-text-secondary">
      Input source
      <select
        aria-label={'Input source for step ' + (i + 1)}
        className={field}
        aria-invalid={brokenSource(s, i)}
        value={s.from}
        onChange={(e) => change(sourceValue(e.target.value))}
      >
        <option value="input">Workflow input</option>
        {i > 0 && <option value="previous">Previous result · {steps[i - 1].tool}</option>}
        {steps.slice(0, i).map((prior, pos) => (
          <option key={pos} value={pos + 1}>
            Result of step {pos + 1} · {prior.tool}
          </option>
        ))}
        {brokenSource(s, i) && (
          <option disabled value={s.from}>
            Choose a new input source
          </option>
        )}
      </select>
      {brokenSource(s, i) && <span role="alert">Select Workflow input or a result from an earlier step.</span>}
    </label>
  );
}
/**
 * An http tool shown as it is saved. It is edited through the API only, and the editor keeps it
 * unchanged on save, so a console save never drops or rewrites a builder's API call.
 */
function HttpTool({ tool, apiReady }: Pick<Props, 'tool' | 'apiReady'>) {
  return (
    <fieldset disabled className="grid min-w-0 gap-4">
      <label className="grid gap-1">
        Tool name
        <input className={field} value={tool.name} readOnly />
      </label>
      <label className="grid gap-1">
        When should the assistant use it?
        <input className={field} value={tool.description} readOnly />
      </label>
      <label className="grid gap-1">
        Inputs
        <input className={field} value={tool.inputs.map(inputLabel).join(', ')} readOnly />
      </label>
      <p className="font-mono text-sm">
        Request: {tool.method} {tool.path}
      </p>
      <p className="text-sm text-text-muted">
        This tool calls your API. Edit it through the API; the console keeps it unchanged when you save.
      </p>
      {apiReady === false && <p className="text-sm text-text-muted">No API key is set, so calls will fail.</p>}
    </fieldset>
  );
}
/** Expose the tool contract alongside the JavaScript or steps implementing it. */
export function ToolEditor(props: Props) {
  const { tool, change } = props;
  if (tool.kind === 'http') return <HttpTool tool={tool} apiReady={props.apiReady} />;
  return (
    <div className="@container grid min-w-0 gap-4">
      <label className="grid gap-1">
        Tool name
        <input className={field} value={tool.name} onChange={(e) => change({ ...tool, name: e.target.value })} />
      </label>
      <label className="grid gap-1">
        When should the assistant use it?
        <input
          className={field}
          value={tool.description}
          onChange={(e) => change({ ...tool, description: e.target.value })}
        />
      </label>
      <label className="grid gap-1">
        Input names (comma-separated)
        <input
          className={field}
          value={tool.inputs.map(inputName).join(',')}
          onChange={(e) =>
            change({ ...tool, inputs: e.target.value ? e.target.value.split(',').map((s) => s.trim()) : [] })
          }
        />
      </label>
      {tool.kind === 'workflow' ? (
        <Steps {...props} />
      ) : (
        <ScriptField
          help="Read named arguments from input. Return a JSON value."
          value={tool.code ?? ''}
          readOnly={props.readOnly}
          onChange={(code) => change({ ...tool, code })}
        />
      )}
    </div>
  );
}

/** Preserve references to surviving producers when removing a step. */
function withoutStep(steps: Step[], index: number) {
  const remaining = steps.map((_, i) => i).filter((i) => i !== index);
  return reorder(steps, remaining);
}

/** Reorder or remove a step without losing the required first-step input. */
function StepOrder({
  steps,
  i,
  save,
  move,
}: {
  /** Ordered function calls in this workflow. */ steps: Step[];
  /** Move the row and restore keyboard focus. */ move: (offset: number) => void;
  /** Position of the current workflow step. */ i: number;
  /** Apply the updated sequence to this draft. */ save: (s: Step[]) => void;
}) {
  const control =
    'grid size-11 place-items-center rounded-md text-text-muted hover:bg-bg-elevated hover:text-text disabled:opacity-35';
  const label = 'step ' + (i + 1);
  return (
    <div className="flex" role="group" aria-label={'Actions for ' + label}>
      <button
        type="button"
        title={'Move ' + label + ' up'}
        aria-label={'Move ' + label + ' up'}
        className={control}
        disabled={!i}
        onClick={() => move(-1)}
      >
        <ArrowUp size={16} />
      </button>
      <button
        type="button"
        title={'Move ' + label + ' down'}
        aria-label={'Move ' + label + ' down'}
        className={control}
        disabled={i === steps.length - 1}
        onClick={() => move(1)}
      >
        <ArrowDown size={16} />
      </button>
      <button
        type="button"
        title={'Remove ' + label}
        aria-label={'Remove ' + label}
        className={control}
        onClick={() => save(withoutStep(steps, i))}
      >
        <Trash2 size={16} />
      </button>
    </div>
  );
}
