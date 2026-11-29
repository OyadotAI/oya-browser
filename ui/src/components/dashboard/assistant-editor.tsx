/** One definition editor for first use, creation and updating an existing identity. */
'use client';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api-client';
import { BrowserProfileField, type BrowserProfile } from './assistant-profile';
import { ModelField, pinFor, type Catalog } from './assistant-model';
import { SkillsField, CapabilityFields, type Definition, type Skill } from './assistant-capabilities';

/** Data and actions from the owning project workspace. */
interface EditorProps {
  /** Project API credential. */ apiKey: string;
  /** Existing record when editing. */ row?: Definition;
  /** First assistant in a new project. */ first?: boolean;
  /** Project-owned choices. */ list: {
    /** Authorized device presets. */ profiles: BrowserProfile[];
    /** Model options. */ catalog: Catalog;
    /** Persisted assistants for affected-use counts. */ items: Definition[] | null;
    /** Forget an independently deleted skill. */ removeSkill: (id: string) => void;
    /** Skill library. */ skills: Skill[];
    /** Integration readiness. */ configured: boolean;
    /** Failure loading refreshed settings. */ error: string;
    /** Retry the catalog. */ retry: () => void;
    /** Keep created skills when closing the editor. */ addSkill: (s: Skill) => void;
  };
  /** Return to the saved detail. */ cancel: () => void;
  /** Apply a confirmed server response. */ saved: (item: Definition) => void;
}
/** Submit only the definition fields, keeping a failed save editable. */
function useDefinitionSave({ apiKey, row, saved }: EditorProps) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  /** Persist the draft only after an explicit submit. */
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const body = {
      ...(data.get('browserProfileId') || row?.browserProfileId
        ? { browserProfileId: data.get('browserProfileId') || null }
        : {}),
      name: data.get('name'),
      instructions: data.get('instructions'),
      model: pinFor(data),
      skillIds: data.getAll('skillIds'),
      plugins: data.getAll('plugins'),
      connections: data.getAll('connections'),
    };
    setBusy(true);
    setError('');
    try {
      saved(
        await api<Definition>(row ? '/assistants/' + row.id : '/assistants', {
          key: apiKey,
          method: row ? 'PUT' : 'POST',
          body,
        }),
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return { error, busy, submit };
}
/** Supply the complete library and saved usage without touching the rest of the form. */
function EditorSkills({ apiKey, list, row }: EditorProps) {
  return (
    <SkillsField
      apiKey={apiKey}
      skills={list.skills}
      selected={row?.skillIds || []}
      added={list.addSkill}
      assistants={list.items ?? []}
      removed={list.removeSkill}
    />
  );
}
/** Direct labels and a single save action work for keyboard, touch and desktop. */
export default function AssistantEditor(props: EditorProps) {
  const { apiKey, row, first, list, cancel } = props;
  const { error, busy, submit } = useDefinitionSave(props);
  const title = editorTitle(props);
  return (
    <form aria-label={title} onSubmit={submit} className={editorClass}>
      <fieldset disabled={busy} className="grid min-w-0 gap-5">
        <legend className="mb-4 text-xl font-semibold">{title}</legend>
        <label className="grid gap-2 text-sm font-medium">
          Name
          <input
            className="field h-11 px-3 text-base"
            name="name"
            defaultValue={row?.name}
            required
            autoFocus={!first}
            placeholder="e.g. Muse"
          />
        </label>
        <label className="grid gap-2 text-sm font-medium">
          Instructions
          <textarea
            className="field min-h-28 p-3 text-base"
            name="instructions"
            defaultValue={row?.instructions}
            required
            placeholder="How should your assistant help people?"
          />
        </label>
        <ModelField apiKey={apiKey} catalog={list.catalog} refresh={list.retry} pin={row?.model} disabled={busy} />
        <BrowserProfileField profiles={list.profiles} saved={row?.browserProfileId} />
        <EditorSkills {...props} />
        <CapabilityFields apiKey={apiKey} row={row} configured={list.configured} />
        {error && <p role="alert">{error}</p>}
        <div className="flex gap-3 border-t border-border pt-4">
          <button className="btn-primary h-11" disabled={!!list.error}>
            {busy ? 'Saving…' : row ? 'Save changes' : 'Create assistant'}
          </button>
          {!first && (
            <button type="button" className="btn-ghost h-11" onClick={cancel}>
              Cancel
            </button>
          )}
        </div>
      </fieldset>
    </form>
  );
}

const editorTitle = ({ row, first }: EditorProps) =>
  row ? 'Edit assistant' : first ? 'Create your first assistant' : 'New assistant';
const editorClass = 'max-w-xl rounded-2xl border border-border bg-bg-card p-5 sm:p-7';
