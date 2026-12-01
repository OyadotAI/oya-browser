/** Send a private test message and show its saved reply in the same conversation. */
'use client';
import { useEffect, useState } from 'react';
import { CornerDownLeft, MessagesSquare } from 'lucide-react';
import { api, errorMessage } from '@/lib/api-client';
/** Saved turn read while waiting for the worker. */
interface Turn {
  /** The emoji the assistant put on the contact's message, if any. */ reaction?: string;
  /** Continue polling until a committed terminal observer finishes. */ tracePending?: boolean;
  /** Safe execution summary on private test messages. */ trace?: {
    /** Display or callable name used to identify this entry. */ name: string;
    /** Workflow owning this step. */ workflow?: string;
    /** Position within the workflow. */ step?: number;
    /** Tool implementing the step. */ tool?: string;
    /** Safe failure category. */ reason?: string;
    /** Outcome recorded for this step. */ status: string;
  }[];
  /** Receipt for polling. */
  id: string;
  /** Worker state. */
  state: string;
  /** Text answer. */
  reply?: string;
}
/** Poll slowly enough to keep an idle test inexpensive. */
const POLL_MS = 1500;

/** Poll a saved receipt and cancel stale requests when the selected assistant changes. */
function usePoll(
  apiKey: string,
  path: string,
  turn: Turn | null,
  waiting: boolean,
  setTurn: (v: Turn) => void,
  setError: (s: string) => void,
) {
  useEffect(() => {
    if (!waiting || !turn) return;
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        api<Turn>(path + '/messages/' + turn.id, { key: apiKey, signal: controller.signal })
          .then(setTurn)
          .catch((e) => {
            if (!controller.signal.aborted) setError(errorMessage(e));
          }),
      POLL_MS,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [apiKey, path, turn, waiting, setTurn, setError]);
}
/** Test messages use a private contact and channel, scoped to this mounted tester. */
function useTester(apiKey: string, id: string) {
  const [contact] = useState(() => crypto.randomUUID());
  const [turn, setTurn] = useState<Turn | null>(null);
  const [sent, setSent] = useState('');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [messageId, setMessageId] = useState(() => crypto.randomUUID());
  const path = '/assistants/' + id;
  const waiting = turn?.state === 'queued' || turn?.state === 'running';
  usePoll(apiKey, path, turn, waiting || !!turn?.tracePending, setTurn, setError);
  /** Keep the retry identifier until a send succeeds. */
  async function send(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      setTurn(
        await api<Turn>(path + '/test-messages', { key: apiKey, method: 'POST', body: { contact, messageId, text } }),
      );
      setSent(text);
      setText('');
      setMessageId(crypto.randomUUID());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const retry = () => {
    setError('');
    setTurn(turn && { ...turn });
  };
  const edit = (value: string) => {
    setText(value);
    setMessageId(crypto.randomUUID());
  };
  return { send, text, sent, edit, busy, waiting, turn, error, retry };
}

/** The contact's message, with the assistant's reaction pinned to its corner the way a chat app shows one. */
function SentBubble({
  text,
  reaction,
}: {
  /** What the tester sent. */ text: string;
  /** The emoji the assistant reacted with, when it did. */ reaction?: string;
}) {
  return (
    <div className="relative ml-auto max-w-[90%]">
      <p className="whitespace-pre-wrap wrap-anywhere rounded-2xl rounded-br-sm border border-border bg-bg-card px-4 py-2.5">
        {text}
      </p>
      {reaction && (
        <span
          role="img"
          aria-label={'Assistant reacted ' + reaction}
          className="absolute -bottom-2.5 left-2 rounded-full border border-border bg-bg-card px-1.5 text-sm leading-6"
        >
          {reaction}
        </span>
      )}
    </div>
  );
}
/** Present the last accepted test and its result without calling a channel gateway. */
function Exchange({ test }: { /** Accepted test and its current receipt. */ test: ReturnType<typeof useTester> }) {
  if (!test.sent) return null;
  return (
    <div className="grid gap-3 rounded-xl bg-bg-sunken p-4" aria-label="Last test">
      <SentBubble text={test.sent} reaction={test.turn?.reaction} />
      <p className="max-w-[95%] whitespace-pre-wrap wrap-anywhere text-text-secondary" aria-live="polite">
        {test.turn?.reply ||
          (test.waiting
            ? 'Waiting for a reply…'
            : 'The assistant could not answer. Check this project’s model settings.')}
      </p>
      {test.turn?.trace && (
        <details>
          <summary>Execution trace</summary>
          <ol>
            {test.turn.trace.map((s, i) => (
              <li key={i}>
                {s.name}
                {s.workflow && ' · ' + s.workflow}
                {s.step && ' · Step ' + s.step}
                {s.tool && ' · ' + s.tool} · {s.status}
                {s.reason && ' · ' + s.reason}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

/** After creation the composer receives focus. Ordinary tab entry keeps focus on navigation. */
export default function AssistantTester({
  apiKey,
  id,
  focus,
}: {
  /** Active project credential. */ apiKey: string;
  /** Selected assistant. */ id: string;
  /** Focus after creation. */ focus: boolean;
}) {
  const test = useTester(apiKey, id);
  return (
    <form onSubmit={test.send} className="grid gap-5 rounded-2xl border border-border bg-bg-card p-5 sm:p-7">
      <header className="flex items-start gap-3">
        <MessagesSquare aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-text-muted" />
        <div>
          <h3 className="text-lg leading-tight font-semibold">Test conversation</h3>
          <p className="mt-1.5 text-sm text-text-muted">Try a private conversation before connecting a number.</p>
        </div>
      </header>
      <Exchange test={test} />
      <label className="grid gap-2 text-sm font-medium">
        Message
        <textarea
          className="field h-auto min-h-24 resize-y rounded-lg p-3 text-base font-normal focus:ring-2"
          rows={2}
          autoFocus={focus}
          required
          disabled={test.busy}
          value={test.text}
          onChange={(e) => test.edit(e.target.value)}
          placeholder="Write a test message…"
        />
      </label>
      {test.error && (
        <div role="alert" className="text-sm text-text-secondary">
          {test.error}
          {(test.waiting || test.turn?.tracePending) && (
            <button type="button" className="ml-2 underline" onClick={test.retry}>
              Retry status check
            </button>
          )}
        </div>
      )}
      <button className="btn-primary h-11 justify-self-start" disabled={test.busy || test.waiting || !test.text.trim()}>
        <CornerDownLeft aria-hidden="true" className="size-4" />
        {test.busy ? 'Sending…' : 'Send test message'}
      </button>
    </form>
  );
}
