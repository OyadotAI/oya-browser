/** Choose a managed assistant, create one, and try its private messaging and WhatsApp controls. */
'use client';
import { useEffect, useRef, useState } from 'react';
import { Code2, Plus, Pencil } from 'lucide-react';
import { DraftCache } from './assistant-program/cache';
import { ProgramTabs } from './assistant-program/tabs';
import type { BrowserProfile } from './assistant-profile';
import AssistantWhatsApp from './assistant-whatsapp';
import AssistantDelete from './assistant-delete';
import AssistantEditor from './assistant-editor';
import type { Definition as Assistant, Skill } from './assistant-capabilities';
import { ModelSettings, type Catalog, type Pin } from './assistant-model';
import AssistantTester from './assistant-tester';
import { api, errorMessage } from '@/lib/api-client';

const CONNECTION_NAMES: Record<string, string> = {
  googlecalendar: 'Google Calendar via Composio',
  hackernews: 'Hacker News',
  jira: 'Jira',
  clickup: 'ClickUp',
  linkedin: 'LinkedIn',
  facebook: 'Facebook',
  gmail: 'Gmail',
  slack: 'Slack',
  googledrive: 'Google Drive',
  googlesheets: 'Google Sheets',
};
/** Project overview delivered together to keep editor assignments consistent. */
interface Overview {
  /** Profiles available to this project. */ browserProfiles?: BrowserProfile[];
  /** Definitions visible to the project. */ assistants: Assistant[];
  /** Project skills. */ skills?: Skill[];
  /** App connection readiness. */ calendarConfigured?: boolean;
  /** Read-only project access. */ readOnly?: boolean;
  /** Project model choices. */ modelChoices?: Catalog;
}
/** Keep the loading state distinct from an actual empty project. */
function useOverview(apiKey: string) {
  const [items, setItems] = useState<Assistant[] | null>(null);
  const [catalog, setCatalog] = useState<Catalog>({ provider: '', defaultModel: '', models: [] });
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [configured, setConfigured] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  const fetching = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetching.current = controller;
    api<Overview>('/assistants', {
      key: apiKey,
      signal: controller.signal,
    })
      .then((v) => {
        if (!controller.signal.aborted) {
          setItems(v.assistants);
          setProfiles(v.browserProfiles || []);
          setSkills(v.skills || []);
          setConfigured(!!v.calendarConfigured);
          setReadOnly(!!v.readOnly);
          if (v.modelChoices) setCatalog(v.modelChoices);
          setError('');
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(errorMessage(e));
      })
      .finally(() => {
        if (fetching.current === controller) fetching.current = null;
      });
    return () => controller.abort();
  }, [apiKey, revision]);
  const retry = () => {
    setError('');
    refresh((v) => v + 1);
  };
  const invalidate = () => {
    if (!fetching.current) return;
    fetching.current.abort();
    retry();
  };
  return { items, profiles, skills, configured, readOnly, error, retry, catalog, setItems, setSkills, invalidate };
}
/** Apply confirmed changes to the list while preserving selection and drafts. */
function useList(apiKey: string) {
  const { setItems, setSkills, ...overview } = useOverview(apiKey);
  const [selected, select] = useState<string | null>(null);
  const items = overview.items;
  const added = (row: Assistant) => {
    setItems((prev) =>
      prev?.some((a) => a.id === row.id) ? prev.map((a) => (a.id === row.id ? row : a)) : [...(prev || []), row],
    );
  };
  const current = items?.find((item) => item.id === (selected ?? items[0]?.id));
  const updateModel = (pin: Pin | null) =>
    setItems((prev) => prev?.map((a) => (a.id === current?.id ? { ...a, model: pin } : a)) || []);
  const addSkill = (s: Skill) => setSkills((prev) => [...prev.filter((x) => x.id !== s.id), s]);
  const removeSkill = (id: string) => {
    overview.invalidate();
    setSkills((prev) => prev.filter((s) => s.id !== id));
    setItems(
      (prev) =>
        prev?.map((a) => (a.skillIds?.includes(id) ? { ...a, skillIds: a.skillIds.filter((s) => s !== id) } : a)) ??
        null,
    );
  };
  const removed = (row: Assistant, latest?: Assistant[]) => {
    overview.invalidate();
    const index = items?.findIndex((item) => item.id === row.id) ?? 0;
    const remaining = latest ?? items?.filter((item) => item.id !== row.id) ?? [];
    select((remaining[index] ?? remaining.at(-1))?.id ?? null);
    setItems(remaining);
  };
  return { ...overview, removed, removeSkill, addSkill, current, select, added, updateModel };
}

/** Visible navigation also works when names wrap on small screens. */
function AssistantList({
  list,
  create,
}: {
  /** Project assistants. */ list: ReturnType<typeof useList>;
  /** Start a new draft. */ create: () => void;
}) {
  return (
    <nav
      aria-label="Your assistants"
      className="grid min-w-0 content-start gap-1 border-b border-border pb-4 md:border-r md:border-b-0 md:pr-4"
    >
      {!list.readOnly && (
        <button type="button" className="btn-ghost mb-2 h-11" onClick={create}>
          <Plus size={16} aria-hidden /> New assistant
        </button>
      )}
      {list.items?.map((a) => (
        <button
          type="button"
          key={a.id}
          aria-current={list.current?.id === a.id ? 'true' : undefined}
          onClick={() => list.select(a.id)}
          className="min-h-11 break-words rounded-r-lg border-l-2 border-transparent px-3 py-2 text-left hover:bg-bg-elevated aria-current:border-accent aria-current:bg-bg-elevated aria-current:font-semibold"
        >
          {a.name}
        </button>
      ))}
    </nav>
  );
}
/** SDK identifiers are selectable without competing with the conversation. */
function Identifier({ id }: { /** Selectable SDK identifier. */ id: string }) {
  return (
    <details className="text-sm text-text-muted">
      <summary className="cursor-pointer py-2">
        <Code2 aria-hidden="true" className="mx-1 inline size-4" /> Assistant ID
      </summary>
      <code className="block select-all break-all px-4 py-2 text-text">{id}</code>
    </details>
  );
}

/** Keep list retry independent from mounted forms and their drafts. */
function LoadError({
  error,
  retry,
}: {
  /** Reason the server failed to list assistants. */ error: string;
  /** Reload the list. */ retry: () => void;
}) {
  return (
    <div role="alert" className="grid justify-items-start gap-3">
      <p>{error}</p>
      <button className="btn-ghost" onClick={retry}>
        Retry
      </button>
    </div>
  );
}
/** Keep conversations and device credentials scoped to the selected assistant. */
function useWorkspace(apiKey: string) {
  const list = useList(apiKey);
  const [fresh, setFresh] = useState('');
  const [previous, setPrevious] = useState('');
  const current = list.current;
  const save = (item: Assistant) => {
    list.added(item);
    list.select(item.id);
    setFresh(item.id);
  };
  const create = () => {
    setPrevious(current?.id || '');
    list.select('');
  };
  return { list, fresh, previous, current, save, create };
}
/** An editor sits beside the mounted tester, preserving its draft and test contact through edits. */
interface DetailProps {
  /** Remove the row and restore focus. */ deleted: (row: Assistant, latest?: Assistant[]) => void;
  /** Active list. */ list: ReturnType<typeof useList>;
  /** Project credential. */ apiKey: string;
  /** Recently created ID. */ fresh: string;
}
/** Mount the editor and the persistent private conversation for this assistant. */
function Detail({ list, apiKey, fresh, deleted }: DetailProps) {
  const row = list.current!;
  const [editing, setEditing] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = () => {
    setEditing(false);
    requestAnimationFrame(() => button.current?.focus());
  };
  return (
    <div className="min-w-0">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <h3 className="break-words text-xl font-semibold">{row.name}</h3>
        {!editing && !list.readOnly && (
          <div className="flex flex-wrap gap-2">
            <button ref={button} className="btn-ghost h-11" onClick={() => setEditing(true)}>
              <Pencil size={15} aria-hidden /> Edit assistant
            </button>
            <AssistantDelete row={row} apiKey={apiKey} removed={deleted} />
          </div>
        )}
      </div>
      {editing && (
        <AssistantEditor
          row={row}
          apiKey={apiKey}
          list={list}
          cancel={close}
          saved={(a) => {
            list.added(a);
            close();
          }}
        />
      )}
      <div hidden={editing}>
        <ProgramTabs apiKey={apiKey} id={row.id} readOnly={list.readOnly}>
          <AssistantTools list={list} apiKey={apiKey} fresh={fresh} />
        </ProgramTabs>
      </div>
    </div>
  );
}
/** The tester's identity stays mounted while the same assistant is edited. */
function AssistantTools({
  list,
  apiKey,
  fresh,
}: {
  /** Active project. */ list: ReturnType<typeof useList>;
  /** Project key. */ apiKey: string;
  /** New assistant ID. */ fresh: string;
}) {
  const row = list.current!;
  return (
    <div className="grid gap-5">
      {list.readOnly ? (
        <p className="whitespace-pre-wrap">{row.instructions}</p>
      ) : (
        <>
          <AssistantTester id={row.id} apiKey={apiKey} focus={fresh === row.id} />
          <AssistantWhatsApp id={row.id} apiKey={apiKey} />
          <ModelSettings
            apiKey={apiKey}
            id={row.id}
            pin={row.model}
            catalog={list.catalog}
            refresh={list.retry}
            onSave={list.updateModel}
          />
        </>
      )}
      <section className="grid gap-3 border-t border-border pt-4">
        <h4 className="font-semibold">Configuration</h4>
        <ProfileSummary row={row} profiles={list.profiles} />
        <Configuration row={row} skills={list.skills} model={list.catalog.defaultModel} />
        <Identifier id={row.id} />
      </section>
    </div>
  );
}
/** Let builders inspect attachments before deciding whether to edit. */
function Configuration({
  row,
  skills,
  model,
}: {
  /** Selected assistant. */ row: Assistant;
  /** Project library. */ skills: Skill[];
  /** Inherited default. */ model: string;
}) {
  const attached = skills.filter((s) => row.skillIds?.includes(s.id)).map((s) => s.name);
  return (
    <details className="rounded-xl border border-border bg-bg-card px-5 py-4">
      <summary className="cursor-pointer font-medium">Skills, plugins and connections</summary>
      <dl className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
        <dt>Model</dt>
        <dd>{row.model?.model || model || 'Project default'}</dd>
        <dt>Skills</dt>
        <dd>{attached.join(', ') || 'None attached'}</dd>
        <dt>Plugins</dt>
        <dd>{(row.plugins ?? ['public-web']).includes('public-web') ? 'Public web browsing' : 'None enabled'}</dd>
        <dt>Connections</dt>
        <dd>{row.connections?.map((slug) => CONNECTION_NAMES[slug] ?? slug).join(', ') || 'None enabled'}</dd>
      </dl>
    </details>
  );
}
/** Restore focus only after the refreshed list has committed and the old dialog has unmounted. */
function useDeleteFocus(removed: ReturnType<typeof useList>['removed']) {
  const container = useRef<HTMLElement>(null);
  const [last, announce] = useState<Assistant | null>(null);
  useEffect(() => {
    if (last) container.current?.querySelector<HTMLElement>('nav [aria-current="true"], input[name="name"]')?.focus();
  }, [last]);
  const deleted = (row: Assistant, latest?: Assistant[]) => {
    removed(row, latest);
    announce(row);
  };
  return { container, announcement: last ? last.name + ' deleted.' : '', deleted };
}
/** The active project owns all mounted assistant controls. */
export default function AssistantsTab({ apiKey }: { /** Active project credential. */ apiKey: string }) {
  const { list, fresh, previous, current, save, create } = useWorkspace(apiKey);
  const { container, announcement, deleted } = useDeleteFocus(list.removed);
  return (
    <DraftCache scope={apiKey}>
      <section ref={container} aria-label="Assistants" className="h-full min-w-0 overflow-y-auto">
        <div className="mx-auto grid max-w-6xl gap-6 px-4 pt-6 pb-12 sm:px-8 lg:pt-9">
          <h2 className="text-2xl font-semibold tracking-tight">Assistants</h2>
          <span className="sr-only" aria-live="polite">
            {announcement}
          </span>
          {list.error && <LoadError error={list.error} retry={list.retry} />}
          {list.items === null ? (
            !list.error && <p role="status">Loading assistants…</p>
          ) : (
            <div className={list.items.length ? 'grid min-w-0 gap-5 md:grid-cols-[224px_minmax(0,1fr)]' : 'min-w-0'}>
              {list.items.length > 0 && <AssistantList list={list} create={create} />}
              {current ? (
                <Detail deleted={deleted} key={current.id} list={list} apiKey={apiKey} fresh={fresh} />
              ) : list.readOnly ? (
                <p>No assistants yet.</p>
              ) : (
                <AssistantEditor
                  apiKey={apiKey}
                  list={list}
                  first={!list.items.length}
                  saved={save}
                  cancel={() => list.select(previous || null)}
                />
              )}
            </div>
          )}
        </div>
      </section>
    </DraftCache>
  );
}

/** Show the saved device preset even in a read-only workspace. */
function ProfileSummary({
  row,
  profiles,
}: {
  /** Assistant definition being inspected. */ row: Assistant;
  /** Device presets available to the current project. */ profiles: BrowserProfile[];
}) {
  return (
    <p className="text-sm">
      Default browser profile ·{' '}
      {row.browserProfileId
        ? profiles.find((p) => p.id === row.browserProfileId)?.name || 'Previously selected profile unavailable'
        : 'Fresh browser'}
    </p>
  );
}
