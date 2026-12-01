/** Let the number owner choose which direct contacts can trigger assistant replies. */
'use client';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { api, errorMessage } from '@/lib/api-client';

/** The administrator’s saved scope and normalized contact numbers. */
interface Policy {
  /** Direct senders that can start a turn. */
  mode: 'all' | 'allowlist' | 'nobody';
  /** International phone numbers saved by the administrator. */
  numbers: string[];
}
/** Project credentials and the selected assistant identify this private form. */
interface Props {
  /** Project credential. */
  apiKey: string;
  /** Assistant identifier. */
  id: string;
  /** A link transition can change the implicit policy on legacy numbers. */
  linked?: boolean;
}
/** Keep edits independent of the device's three-second status polling. */
function useDraft() {
  const [saved, setSaved] = useState<Policy | null>(null);
  const [mode, setMode] = useState<Policy['mode']>('nobody');
  const [numbers, setNumbers] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const dirty = !!saved && (saved.mode !== mode || saved.numbers.join('\n') !== numbers);
  const resetNotice = () => {
    setError('');
    setNotice('');
  };
  const changeMode = (value: Policy['mode']) => {
    setMode(value);
    resetNotice();
  };
  const changeNumbers = (value: string) => {
    setNumbers(value);
    resetNotice();
  };
  return {
    saved,
    setSaved,
    mode,
    setMode,
    numbers,
    setNumbers,
    error,
    setError,
    notice,
    setNotice,
    resetNotice,
    dirty,
    changeMode,
    changeNumbers,
  };
}
/** Refresh a clean editor when a device transition changes its default. Keep local edits and fence stale reads. */
function useLoadPolicy(
  draft: ReturnType<typeof useDraft>,
  version: React.RefObject<number>,
  path: string,
  apiKey: string,
  retry: number,
  linked?: boolean,
) {
  const { setMode, setNumbers, setSaved, setError } = draft;
  const sync = useEffectEvent((row: Policy) => {
    if (!draft.dirty) {
      setMode(row.mode);
      setNumbers(row.numbers.join('\n'));
    }
    setSaved(row);
  });
  useEffect(() => {
    const seen = version.current;
    const controller = new AbortController();
    void api<Policy>(path, { key: apiKey, signal: controller.signal })
      .then((row) => {
        if (!controller.signal.aborted && version.current === seen) sync(row);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(errorMessage(e));
      });
    return () => controller.abort();
  }, [path, apiKey, retry, linked, setError, version]);
}
/** Load once per editor so polling the pairing state never replaces unsaved numbers. */
function usePolicy({ id, apiKey, linked }: Props) {
  const path = '/assistants/' + id + '/whatsapp/reply-policy';
  const draft = useDraft();
  const { saved, mode, numbers, setError, setSaved, setNumbers, resetNotice, setNotice } = draft;
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const field = useRef<HTMLTextAreaElement>(null);
  const version = useRef(0);
  useLoadPolicy(draft, version, path, apiKey, retry, linked);
  /** Keep a failed draft available for correction and display the server's canonical values on success. */
  async function save() {
    version.current++;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const entries = numbers.trim() ? numbers.trimEnd().split('\n') : [];
      const list = mode === 'allowlist' ? entries : (saved?.numbers ?? []);
      const row = await api<Policy>(path, { key: apiKey, method: 'PUT', body: { mode, numbers: list } });
      setSaved(row);
      setNumbers(row.numbers.join('\n'));
      setNotice('Reply settings saved.');
    } catch (e) {
      setError(errorMessage(e));
      requestAnimationFrame(() => field.current?.focus());
    } finally {
      setBusy(false);
    }
  }
  return {
    ...draft,
    field,
    busy,
    save,
    retryLoad: () => {
      resetNotice();
      setRetry((v) => v + 1);
    },
  };
}
/** Pairing is independent of edits, including edits made before linking a number. */
export default function WhatsAppPolicy(props: Props) {
  const form = usePolicy(props);
  const { saved, error, notice, retryLoad, busy, dirty, save } = form;
  return (
    <div className="mt-5 grid gap-2 border-t border-border pt-5">
      {saved ? (
        <>
          <PolicyFields form={form} id={props.id} />
          <button
            type="button"
            className="btn-primary mt-2 min-h-11 justify-self-start"
            disabled={!dirty || busy}
            onClick={save}
          >
            {busy ? 'Saving…' : 'Save reply settings'}
          </button>
        </>
      ) : error ? (
        <button type="button" className="btn-ghost min-h-11 justify-self-start" onClick={retryLoad}>
          Retry loading reply settings
        </button>
      ) : (
        <p>Loading reply settings…</p>
      )}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}

/** Reveal contact numbers only when the allow list is being edited. */
function PolicyFields({
  form,
  id,
}: {
  /** Current administrator draft. */ form: ReturnType<typeof usePolicy>;
  /** Accessible description suffix. */ id: string;
}) {
  const { mode, numbers, busy, changeMode, changeNumbers, field } = form;
  return (
    <>
      <label className="grid gap-2">
        Who can the assistant reply to?
        <select
          className="field min-h-11 px-3 text-base"
          disabled={busy}
          value={mode}
          onChange={(e) => changeMode(e.target.value as Policy['mode'])}
        >
          <option value="nobody">Nobody</option>
          <option value="allowlist">Allow list</option>
          <option value="all">All</option>
        </select>
      </label>
      {mode === 'allowlist' && (
        <>
          <label className="grid gap-2">
            Allowed phone numbers
            <textarea
              className="field h-auto min-h-28 w-full resize-y px-3 py-2 text-base"
              rows={4}
              ref={field}
              disabled={busy}
              value={numbers}
              aria-describedby={'wa-numbers-' + id}
              onChange={(e) => changeNumbers(e.target.value)}
            />
          </label>
          <p id={'wa-numbers-' + id} className="text-sm text-text-muted">
            Enter one number per line, including + and the country code.
            {!numbers.trim() && ' An empty list allows no replies.'}
          </p>
        </>
      )}
    </>
  );
}
