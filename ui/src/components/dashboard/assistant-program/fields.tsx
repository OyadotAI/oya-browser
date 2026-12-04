/** Author JavaScript event handlers and model-callable tools. */
import { WELCOME, type EventContract, type Program, type Tool } from './definitions';
import { workflowInputs } from './workflow';
import { ScriptField } from './script-field';
import { ToolEditor } from './tool-editor';
const JSON_INDENT = 2;
const button = 'btn-ghost min-h-11 justify-self-start';
/** Manage the supported lifecycle events in one assistant-owned draft. */
interface EventProps {
  /** Lifecycle metadata supported by the current runtime. */ catalog: EventContract[];
  /** Current unsaved assistant program. */ draft: Program;
  /** Apply an edit to the owning draft. */ change: (p: Program) => void;
  /** Allow inspection without changing the definition. */ readonly: boolean;
  /** Prevent edits during a save while keeping operator controls visible. */ busy: boolean;
  /** Display or callable name used to identify this entry. */ name: string;
  /** Choose the active definition in the editor. */ select: (n: string) => void;
}
/** Edit the selected lifecycle handler. */
export function Events({ draft, change, readonly, busy, select, name, catalog }: EventProps) {
  const event = catalog.find((e) => e.name === name);
  if (!event) return <p role="status">Event definitions are unavailable. Refresh the dashboard to reload them.</p>;
  const code = draft.events[name];
  const update = (value?: string) => {
    const events = { ...draft.events };
    if (value === undefined) delete events[name];
    else events[name] = value;
    change({ ...draft, events });
  };
  return (
    <>
      <Picker {...{ catalog, draft, select, name }} />
      <Contract event={event} showSample={code === undefined || readonly} />
      {code !== undefined ? (
        <>
          <ScriptField key={name} value={code} readOnly={readonly || busy} onChange={update} />
          {!readonly && (
            <button className={button} onClick={() => update()}>
              Remove function
            </button>
          )}
        </>
      ) : (
        !readonly && (
          <button className={button} onClick={() => update(event.code)}>
            Add function
          </button>
        )
      )}
    </>
  );
}
/** Show the operation boundary, its return contract and example payload together. */
function Contract({
  event,
  showSample,
}: {
  /** Runtime contract for the selected hook. */ event: EventContract;
  /** Show the example when an editable test input is unavailable. */ showSample: boolean;
}) {
  return (
    <div className="grid gap-2 border-l-2 border-border pl-4">
      <p>{event.when}</p>
      <p className="text-sm text-text-muted">{event.help}</p>
      {showSample && (
        <details>
          <summary className="cursor-pointer text-sm">Sample payload</summary>
          <pre className="overflow-x-auto py-2 text-sm">{JSON.stringify(event.sample, null, JSON_INDENT)}</pre>
        </details>
      )}
    </div>
  );
}
/** Group real runtime events by the lifecycle stage in which they occur. */
function Picker({ catalog, draft, select, name }: Pick<EventProps, 'catalog' | 'draft' | 'select' | 'name'>) {
  return (
    <label className="grid gap-2">
      Event · {catalog.length} available
      <select className="field h-11 px-3" value={name} onChange={(e) => select(e.target.value as typeof name)}>
        {[...new Set(catalog.map((e) => e.group))].map((group) => (
          <optgroup key={group} label={group}>
            {catalog
              .filter((e) => e.group === group)
              .map((e) => (
                <option key={e.name} value={e.name}>
                  {e.label}
                  {Object.hasOwn(draft.events, e.name) ? ' · Configured' : ''}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
    </label>
  );
}
/** Choose or add a model-callable tool without overwriting definitions. */
interface ToolProps {
  /** Select the first remaining tool with fresh editor history after deletion. */ reset: () => void;
  /** Lock code during an in-flight revision save. */ busy: boolean;
  /** Current unsaved assistant program. */ draft: Program;
  /** Position of the selected tool. */ index: number;
  /** Choose the active definition in the editor. */ select: (i: number) => void;
  /** Apply an edit to the owning draft. */ change: (p: Program) => void;
  /** Allow inspection without changing the definition. */ readonly: boolean;
  /** Whether an API key is set for http tools. */ apiReady: boolean;
}
/** Keep tool creation and selection independent of the active editor. */
export function Tools(props: ToolProps) {
  const { draft, index, select, change, readonly } = props;
  const tool = draft.tools[index];
  const save = (tools: Tool[]) => change({ ...draft, tools });
  return (
    <>
      {draft.tools.length > 0 && (
        <label className="grid gap-2">
          Tool
          <select className="field h-11 px-3" value={index} onChange={(e) => select(Number(e.target.value))}>
            {draft.tools.map((t, i) => (
              <option key={i} value={i}>
                {t.name || 'Untitled'} · {t.kind}
              </option>
            ))}
          </select>
        </label>
      )}
      {!readonly && <ToolButtons {...props} />}
      {tool ? (
        <>
          <fieldset className="min-w-0 border-t border-border pt-5" disabled={readonly}>
            <ToolEditor
              key={index}
              readOnly={readonly || props.busy}
              tool={tool}
              apiReady={props.apiReady}
              required={workflowInputs(tool, draft.tools)}
              functions={draft.tools.filter((t) => t.kind === 'function' && t.name).map((t) => t.name)}
              change={(value) => save(draft.tools.map((t, i) => (i === index ? value : t)))}
            />
          </fieldset>
          {!readonly && (
            <button
              className={button}
              onClick={() => {
                save(draft.tools.filter((_, i) => i !== index));
                props.reset();
              }}
            >
              Remove tool
            </button>
          )}
        </>
      ) : (
        <p>No tools defined.</p>
      )}
    </>
  );
}
/** Add new definitions or load the starter workflow into the draft. */
function ToolButtons({ draft, change, select }: ToolProps) {
  const save = (tools: Tool[]) => change({ ...draft, tools });
  const append = (tools: Tool[]) => {
    save([...draft.tools, ...tools]);
    select(draft.tools.length + tools.length - 1);
  };
  const create = (kind: Tool['kind']) =>
    append([
      {
        kind,
        name: '',
        description: '',
        inputs: [],
        ...(kind === 'function' ? { code: 'return input;' } : { steps: [] }),
      },
    ]);
  return (
    <div className="flex flex-wrap gap-2">
      <button className={button} onClick={() => create('function')}>
        New function
      </button>
      <button className={button} onClick={() => create('workflow')}>
        New workflow
      </button>
      {!WELCOME.some((w) => draft.tools.some((t) => t.name === w.name)) && (
        <button className={button} onClick={() => append(structuredClone(WELCOME))}>
          Use welcome example
        </button>
      )}
    </div>
  );
}
