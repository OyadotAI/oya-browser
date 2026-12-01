/** Delete a selected assistant only after its owner confirms the consequences. */
'use client';
import { useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { api, ApiError, errorMessage } from '@/lib/api-client';
import { Status } from '@/lib/http-status';
import { Confirm } from '@/components/ui/dialog';
import type { Definition } from './assistant-capabilities';

/** A lost success response can make a retry return 404. Check the project list before treating it as success. */
async function erase(key: string, id: string) {
  try {
    await api('/assistants/' + encodeURIComponent(id), { key, method: 'DELETE' });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== Status.NOT_FOUND) throw error;
    const { assistants } = await api<{ /** Definitions still present in this project. */ assistants: Definition[] }>(
      '/assistants',
      { key },
    );
    if (assistants.some((row) => row.id === id)) throw error;
    return assistants;
  }
}
/** Keep the confirmed ID stable and allow retry without losing the selected assistant. */
function useRemoval(apiKey: string, removed: (row: Definition, current?: Definition[]) => void) {
  const [target, open] = useState<Definition | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const close = () => {
    if (!pending.current) {
      open(null);
      setError('');
    }
  };
  /** A second click during the same request must never reach the server. */
  async function confirm() {
    if (!target || pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const current = await erase(apiKey, target.id);
      removed(target, current);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { target, open, close, confirm, busy, error };
}
/** Existing editable definitions expose removal beside Edit assistant. */
export default function AssistantDelete({
  row,
  apiKey,
  removed,
}: {
  /** Saved definition. */ row: Definition;
  /** Current project credential. */ apiKey: string;
  /** Apply confirmed removal and recover focus. */ removed: (row: Definition, current?: Definition[]) => void;
}) {
  const d = useRemoval(apiKey, removed);
  return (
    <>
      <button type="button" className="btn-ghost h-11" onClick={() => d.open(row)}>
        <Trash2 size={15} aria-hidden /> Delete assistant
      </button>
      <Confirm
        open={!!d.target}
        onClose={d.close}
        onConfirm={d.confirm}
        busy={d.busy}
        danger
        cancelFirst
        title={`Delete “${d.target?.name}”?`}
        confirmLabel={d.error ? 'Try again' : 'Delete assistant'}
        body={
          <div className="grid gap-3 text-base">
            <p>
              This permanently deletes its conversations, contact memory and saved connection settings. Its WhatsApp
              replies will stop.
            </p>
            {d.error && <p role="alert">{d.error}</p>}
          </div>
        }
      />
    </>
  );
}
