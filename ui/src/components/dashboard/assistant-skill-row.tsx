/** Keep detaching instructions from this draft separate from deleting them project-wide. */
'use client';
import { useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { api, ApiError, errorMessage } from '@/lib/api-client';
import { Status } from '@/lib/http-status';
import { Confirm } from '@/components/ui/dialog';
import type { Skill } from './assistant-capabilities';

/** The project overview supplies the number of current saved assignments. */
interface Props {
  /** Project-scoped credential. */ apiKey: string;
  /** Library record rather than a draft copy. */ skill: Skill;
  /** Assistants currently using the saved skill. */ users: string[];
  /** Selection in this form. */ checked: boolean;
  /** Set the draft checkbox. */ toggle: (on: boolean) => void;
  /** Reconcile a confirmed removal across this workspace. */ removed: () => void;
}
/** A 404 on retry can follow a successful delete whose response was lost. */
async function erase(apiKey: string, id: string) {
  try {
    await api('/assistants/skills/' + encodeURIComponent(id), { key: apiKey, method: 'DELETE' });
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== Status.NOT_FOUND) throw e;
    const list = await api<{ /** Project-owned skill library. */ skills: Skill[] }>('/assistants', { key: apiKey });
    if (list.skills.some((s) => s.id === id)) throw e;
  }
}
/** Hold this row open after a failed deletion and reject duplicate confirmations. */
function useDelete({ apiKey, skill, removed }: Props) {
  const [open, show] = useState(false),
    [error, fail] = useState(''),
    [busy, setBusy] = useState(false);
  const pending = useRef(false);
  /** Cancel before submitting a project-level mutation. */
  const close = () => {
    if (!pending.current) {
      show(false);
      fail('');
    }
  };
  /** Preserve the open row after failure so the same deletion can be retried. */
  async function confirm() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    fail('');
    try {
      await erase(apiKey, skill.id);
      removed();
    } catch (e) {
      fail(errorMessage(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { open, show, error, busy, close, confirm };
}
/** Expose deletion beside the checkbox, outside its label and without submitting the parent form. */
export function SkillRow(props: Props) {
  const { skill, checked, toggle, users } = props;
  const d = useDelete(props);
  return (
    <div className="flex min-h-11 items-center gap-3">
      <label className="flex min-h-11 min-w-0 flex-1 items-center gap-3">
        <input
          type="checkbox"
          name="skillIds"
          value={skill.id}
          checked={checked}
          onChange={(e) => toggle(e.target.checked)}
        />
        <span className="break-words">{skill.name}</span>
      </label>
      <button
        type="button"
        className="btn-ghost h-11 shrink-0"
        aria-label={'Delete skill ' + skill.name}
        onClick={() => d.show(true)}
      >
        <Trash2 size={16} aria-hidden /> Delete skill
      </button>
      <Confirm
        open={d.open}
        cancelFirst
        danger
        onClose={d.close}
        onConfirm={d.confirm}
        busy={d.busy}
        title={'Delete “' + skill.name + '”?'}
        confirmLabel={d.error ? 'Try again' : 'Delete skill'}
        body={
          <>
            <Impact users={users} />
            {d.error && <p role="alert">{d.error}</p>}
          </>
        }
      />
    </div>
  );
}

/** Name the saved assistants affected by the permanent project-level removal. */
function Impact({ users }: { /** Saved assignment names. */ users: string[] }) {
  const count = users.length;
  const impact =
    count === 0
      ? 'No saved assistants use this skill.'
      : count === 1
        ? '1 saved assistant uses this skill.'
        : count + ' saved assistants use this skill.';
  return (
    <p>
      {impact} {users.length > 0 && users.join(', ') + '. '}Deleting it removes it from the project library
      {count ? ' and every assistant that uses it' : ''} immediately.
    </p>
  );
}
