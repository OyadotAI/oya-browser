/** A shared revisioned draft for event handlers, tools and workflow steps. */
import { useDraftCache } from './cache';
import { useEffect, useState } from 'react';
import { api, errorMessage } from '@/lib/api-client';
import type { Saved } from './definitions';
import { type Program } from './definitions';
import { Events, Tools } from './fields';
import { workflowInputs, brokenSource } from './workflow';
import { toolSample } from './sample';
import { PreviewPanel } from './preview';
/** State and callbacks supplied by the owning editor. */ interface Props {
  /** Active project credential for authenticated requests. */ apiKey: string;
  /** Stable project-scoped identifier. */ id: string;
  /** Allow inspection without changing the definition. */ readOnly: boolean;
  /** Currently visible authoring panel. */ tab: 'Events' | 'Tools';
}
const button = 'btn-ghost min-h-11';
/** Preview and persist the draft across both programming tabs. */
export default function Workspace({ apiKey, id, readOnly, tab }: Props) {
  const path = '/assistants/' + id + '/program';
  const state = useDraft(path, apiKey);
  const { draft } = state;
  return (
    <section
      role="tabpanel"
      aria-labelledby={id + tab}
      id={id + tab + '-panel'}
      className="grid min-w-0 gap-5 rounded-xl border border-border bg-bg-card p-4 sm:p-6"
    >
      <h3 className="text-lg font-semibold">{tab === 'Events' ? 'Event handlers' : 'Assistant tools'}</h3>
      {state.err && (
        <p role="alert">
          {state.err}{' '}
          <button className={button} onClick={state.reload}>
            Reload saved program
          </button>
        </p>
      )}
      {!draft && !state.err && <p role="status">Loading…</p>}
      {draft && <Panels state={state} draft={draft} path={path} apiKey={apiKey} readOnly={readOnly} tab={tab} />}
    </section>
  );
}

/** State and callbacks supplied by the owning editor. */ type PanelsProps = Omit<Props, 'id'> & {
  /** Shared draft and save state for the editor. */ state: ReturnType<typeof useDraft>;
  /** Current unsaved assistant program. */ draft: Program;
  /** Project-scoped assistant program endpoint. */ path: string;
};
/** Keep the selected event and tool while changing tabs. */
function Panels({ state, draft, path, apiKey, readOnly, tab }: PanelsProps) {
  const [event, chooseEvent] = useState('message.received');
  const [samples] = useState(() => new Map<string, string>());
  const [index, chooseTool] = useState(0);
  const [generation, setGeneration] = useState(0);
  const reset = () => {
    chooseTool(0);
    setGeneration((n) => n + 1);
  };

  const catalog = state.saved?.eventCatalog || [];
  const contract = catalog.find((e) => e.name === event);
  const tool = draft?.tools[index];
  const fields = tool ? workflowInputs(tool, draft.tools) : new Map<string, string[]>();
  const isEvent = tab === 'Events';
  const name = isEvent ? event : tool?.name;
  const editorProps = { draft, change: state.set, busy: state.busy, readonly: readOnly };

  return (
    <fieldset disabled={state.busy} className="grid min-w-0 gap-4">
      {isEvent ? (
        <Events key={generation} {...editorProps} catalog={catalog} name={event} select={chooseEvent} />
      ) : (
        <Tools
          key={generation}
          {...editorProps}
          reset={reset}
          index={index}
          select={chooseTool}
          apiReady={state.saved?.apiReady !== false}
        />
      )}
      {!readOnly && name && (!isEvent || Object.hasOwn(draft.events, event)) && (
        <PreviewPanel
          key={tab + name}
          samples={samples}
          fields={isEvent ? undefined : fields}
          path={path}
          apiKey={apiKey}
          kind={isEvent ? 'event' : 'tool'}
          name={name}
          program={draft}
          sample={isEvent ? contract?.sample || {} : toolSample([...fields.keys()], tool)}
          locked={!isEvent && tool?.kind === 'http' && state.saved?.administrator === false}
        />
      )}
      {!readOnly && <SaveBar state={state} reset={reset} />}
    </fieldset>
  );
}
/** Persist or discard both tabs as one revision. */
function SaveBar({
  state,
  reset,
}: {
  /** Shared draft and save state for the editor. */ state: ReturnType<typeof useDraft>;
  /** Restore the current tool selection after discarding changes. */ reset: () => void;
}) {
  const dirty = !!state.draft && state.draft !== state.saved?.program;
  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
      <button
        className="btn-primary h-11"
        disabled={!dirty || !!state.draft?.tools.some((t) => t.steps?.some(brokenSource))}
        onClick={state.save}
      >
        {state.busy ? 'Saving…' : 'Save changes'}
      </button>
      {dirty && (
        <button
          className={button}
          onClick={() => {
            state.set(state.saved!.program);
            reset();
          }}
        >
          Discard changes
        </button>
      )}
      <span role="status">{state.notice || (dirty ? 'Unsaved changes' : '')}</span>
    </div>
  );
}

/** Save only against the revision the builder inspected. */
function useDraft(path: string, key: string) {
  const cache = useDraftCache();
  const [saved, setSaved] = useState<Saved | null>(null);
  const [draft, set] = useState<Program | null>(null);
  const [err, error] = useState('');
  const [busy, working] = useState(false);
  const [request, reload] = useState(0);
  const [notice, say] = useState('');
  useLoadDraft(path, key, request, setSaved, set, say, error);
  /** Execute the current editor action and retain errors for retry. */ async function save() {
    if (!saved || !draft) return;
    working(true);
    error('');
    say('');
    try {
      const value = await api<Saved>(path, { key, method: 'PUT', body: { revision: saved.revision, program: draft } });
      if (cache?.get(path)?.program === draft) cache.delete(path);
      setSaved(value);
      set(value.program);
      say('Changes saved.');
    } catch (e) {
      error(errorMessage(e));
    } finally {
      working(false);
    }
  }
  return {
    saved,
    draft,
    set: (v: Program) => {
      if (saved && v !== saved.program) cache?.set(path, { program: v, saved });
      else cache?.delete(path);
      set(v);
      say('');
    },
    busy,
    save,
    err,
    notice,
    reload: () => {
      cache?.delete(path);
      reload((v) => v + 1);
    },
  };
}
/** Ignore stale loads after changing projects or choosing a different assistant. */
function useLoadDraft(
  path: string,
  key: string,
  request: number,
  setSaved: (s: Saved) => void,
  set: (s: Program) => void,
  say: (s: string) => void,
  error: (s: string) => void,
) {
  const cache = useDraftCache();
  useEffect(() => {
    const c = new AbortController();

    api<Saved>(path, { key, signal: c.signal })
      .then((v) => {
        if (!c.signal.aborted) {
          const local = cache?.get(path);
          error(
            local && local.saved.revision !== v.revision
              ? 'The saved program changed. Your local edits are still here.'
              : '',
          );
          setSaved(local?.saved ?? v);
          set(local?.program ?? v.program);
          say('');
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) error(errorMessage(e));
      });
    return () => c.abort();
  }, [path, key, request, setSaved, set, say, error, cache]);
}
