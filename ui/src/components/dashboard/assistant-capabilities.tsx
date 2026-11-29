/** Reusable project instructions and optional tools for a single assistant. */
'use client';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api-client';

/** Private project library entry. */
export interface Skill {
  /** Stable assignment identity. */ id: string;
  /** Builder's label. */ name: string;
  /** Instructions added to the private model context. */ instructions: string;
}
/** Saved settings of a managed assistant. */
export interface Definition {
  /** Assistant identity. */ id: string;
  /** Display name. */ name: string;
  /** Base instructions. */ instructions: string;
  /** Optional pinned provider and model. */ model?: import('./assistant-model').Pin | null;
  /** Attached project skill IDs. */ skillIds?: string[];
  /** Enabled built-in capabilities. */ plugins?: string[];
  /** Apps contacts can connect. */ connections?: string[];
}
/** The new skill is saved to the library independently from assigning it to the current assistant. */
interface NewSkillProps {
  /** Active project. */ apiKey: string;
  /** Attach the saved skill to the draft. */ added: (s: Skill) => void;
  /** Exit skill creation. */ close: () => void;
}
/** Enter in the nested skill name must not submit the assistant draft. */
function keepSkillDraft(e: React.KeyboardEvent<HTMLInputElement>) {
  if (e.key === 'Enter') e.preventDefault();
}
/** Create one project library entry. */
function NewSkill({ apiKey, added, close }: NewSkillProps) {
  const [name, setName] = useState('');
  const [instructions, setInstructions] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  /** Save a named reusable skill without submitting the enclosing assistant. */
  async function save() {
    setBusy(true);
    setError('');
    try {
      added(await api<Skill>('/assistants/skills', { key: apiKey, method: 'POST', body: { name, instructions } }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <fieldset disabled={busy} className="grid gap-3 rounded-lg border border-border p-4">
      <legend className="px-1 font-medium">New project skill</legend>
      <label className="grid gap-1">
        Skill name
        <input
          className="field h-11 px-3"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={keepSkillDraft}
          autoFocus
        />
      </label>
      <label className="grid gap-1">
        Skill instructions
        <textarea
          className="field min-h-20 p-3"
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="flex gap-2">
        <button type="button" className="btn-ghost h-11" disabled={!name.trim() || !instructions.trim()} onClick={save}>
          {busy ? 'Saving…' : 'Save skill'}
        </button>
        <button type="button" className="btn-ghost h-11" onClick={close}>
          Cancel skill
        </button>
      </div>
    </fieldset>
  );
}
/** Project skills can be assigned to several assistants without copying their instructions. */
export function SkillsField({
  apiKey,
  skills,
  selected,
  added,
}: {
  /** Active project. */ apiKey: string;
  /** Available project library. */ skills: Skill[];
  /** Initially attached IDs. */ selected: string[];
  /** Update the shared library in place. */ added: (skill: Skill) => void;
}) {
  const [open, setOpen] = useState(false);
  const [ids, setIds] = useState(selected);
  const toggle = (id: string, on: boolean) => setIds((prev) => (on ? [...prev, id] : prev.filter((i) => i !== id)));
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1 font-medium">Skills</legend>
      {skills.length === 0 && (
        <p className="text-sm text-text-muted">Create a project skill to reuse instructions across assistants.</p>
      )}
      {skills.map((s) => (
        <label key={s.id} className="flex min-h-11 items-center gap-3">
          <input
            type="checkbox"
            name="skillIds"
            value={s.id}
            checked={ids.includes(s.id)}
            onChange={(e) => toggle(s.id, e.target.checked)}
          />
          <span>{s.name}</span>
        </label>
      ))}
      {open ? (
        <NewSkill
          apiKey={apiKey}
          added={(s) => {
            added(s);
            toggle(s.id, true);
            setOpen(false);
          }}
          close={() => setOpen(false)}
        />
      ) : (
        <button type="button" className="btn-ghost h-11 justify-self-start" onClick={() => setOpen(true)}>
          New skill
        </button>
      )}
    </fieldset>
  );
}
/** Read-only integrations are opt-in per assistant and accounts belong to individual contacts. */
export function CapabilityFields({
  row,
  configured,
}: {
  /** Current definition, or defaults on creation. */ row?: Definition;
  /** Operator has configured Composio and a public return address. */ configured: boolean;
}) {
  return (
    <>
      <fieldset>
        <legend className="font-medium">Plugins</legend>
        <label className="flex min-h-11 items-center gap-3">
          <input
            type="checkbox"
            name="plugins"
            value="public-web"
            defaultChecked={(row?.plugins ?? ['public-web']).includes('public-web')}
          />
          Public web browsing
        </label>
        <p className="text-sm text-text-muted">Read public links and search for current information.</p>
      </fieldset>
      <fieldset>
        <legend className="font-medium">Connections</legend>
        <label className="flex min-h-11 items-center gap-3">
          <input
            type="checkbox"
            name="connections"
            value="googlecalendar"
            defaultChecked={row?.connections?.includes('googlecalendar')}
          />
          Google Calendar via Composio
        </label>
        <p className="text-sm text-text-muted">
          {configured
            ? 'Each WhatsApp contact connects their own calendar to ask about their next event.'
            : 'Requires a Composio API key, a Google Calendar auth configuration, and a public HTTPS URL on this server.'}
        </p>
      </fieldset>
    </>
  );
}
