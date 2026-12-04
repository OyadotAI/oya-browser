/** Exercise the current draft with explicit sample input and show actual step results. */
import { useId, useRef, useState } from 'react';
import { api, errorMessage } from '@/lib/api-client';
import type { Program } from './definitions';
import { parseSample } from './sample';
const JSON_INDENT = 2;
/** Actual results from a draft execution. */ interface Preview {
  /** Whether the sample completed successfully. */ ok: boolean;
  /** True when an http tool test sent a real request to the assistant's API. */ live?: boolean;
  /** Says a real request was made, beside `live`. */ note?: string;
  /** JSON value returned by execution. */ output?: unknown;
  /** Builder-facing failure detail when execution fails. */ error?: string;
  /** Steps observed during this execution. */ trace: {
    /** Display or callable name used to identify this entry. */ name: string;
    /** Console lines visible only in a draft run. */ logs?: string[];
    /** Outcome recorded for this step. */ status: string;
    /** Sample arguments supplied to the function. */ input?: unknown;
    /** JSON value returned by execution. */ output?: unknown;
  }[];
}
/** State and callbacks supplied by the owning editor. */ interface Props {
  /** Project-scoped assistant program endpoint. */ path: string;
  /** Active project credential for authenticated requests. */ apiKey: string;
  /** Selects the execution contract. */ kind: string;
  /** Display or callable name used to identify this entry. */ name: string;
  /** Assistant-owned events and callable tools. */ program: Program;
  /** Sample drafts owned by this assistant workspace. */ samples: Map<string, string>;
  /** Workflow steps that consume each original argument. */ fields?: Map<string, string[]>;
  /** Initial JSON input for an isolated test. */ sample: object;
  /** An http tool that only an administrator can test: its test runs without the API key. */ locked?: boolean;
}
/** Sample runs never submit a conversation or send a channel reply. */
function usePreview({ path, apiKey, kind, name, program, sample, samples, fields }: Props) {
  const key = kind + '/' + name;
  const [override, edit] = useState(() => samples.get(key));
  const input = override ?? JSON.stringify(sample, null, JSON_INDENT);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [issue, report] = useState('');
  const [result, setResult] = useState<Preview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const setInput = (value?: string) => {
    if (value === undefined) samples.delete(key);
    else samples.set(key, value);
    edit(value);
    report('');
    setError('');
    setResult(null);
  };
  /** Validate locally, move focus to the invalid input and preserve it for correction. */
  async function run() {
    const parsed = parseSample(input, kind, sample, fields);
    if ('error' in parsed) {
      report(parsed.error!);
      setError('');
      setResult(null);
      editor.current?.focus();
      return;
    }
    report('');
    setBusy(true);
    setError('');
    setResult(null);
    try {
      setResult(
        await api<Preview>(path + '/test', {
          key: apiKey,
          method: 'POST',
          body: { kind, name, program, input: parsed.value },
        }),
      );
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return { input, setInput, result, error, issue, editor, busy, run };
}
/** Run sample data and inspect the returned value and individual steps. */
export function PreviewPanel(props: Props) {
  const { input, setInput, result, error, issue, editor, busy, run } = usePreview(props);
  const id = useId();
  return (
    <section className="grid gap-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <label htmlFor={id}>Sample input (JSON)</label>
        <button type="button" className="min-h-11 px-2 text-sm underline" disabled={busy} onClick={() => setInput()}>
          Use example
        </button>
      </div>
      <textarea
        id={id}
        ref={editor}
        className="field min-h-28 p-3 font-mono"
        value={input}
        spellCheck={false}
        readOnly={busy}
        aria-invalid={!!issue}
        aria-describedby={issue ? id + '-error' : undefined}
        onChange={(e) => setInput(e.target.value)}
      />
      {issue && (
        <p role="alert" id={id + '-error'}>
          {issue}
        </p>
      )}
      <button type="button" className="btn-ghost h-11 justify-self-start" disabled={busy} onClick={run}>
        {busy ? 'Running…' : 'Run test'}
      </button>
      {props.locked && <p className="text-sm text-text-muted">Only a project administrator can test this tool.</p>}
      {error && <p role="alert">{error}</p>}
      {result && <Result result={result} />}
    </section>
  );
}
/** Lines the test's steps printed, when any did. */
function Logs({ result }: { /** Actual draft execution response. */ result: Preview }) {
  if (!result.trace.some((step) => step.logs?.length)) return null;
  return (
    <section className="my-3 rounded-lg bg-bg-sunken p-3" aria-label="Console">
      <h4 className="text-sm font-medium">Console</h4>
      <pre className="whitespace-pre-wrap break-all">{result.trace.flatMap((step) => step.logs || []).join('\n')}</pre>
    </section>
  );
}
/** Keep the returned JSON, console and ordered execution trace together. */
function Result({ result }: { /** Actual draft execution response. */ result: Preview }) {
  return (
    <div aria-live="polite">
      <Logs result={result} />
      <h4>{result.ok ? 'Test completed' : 'Test failed'}</h4>
      {result.live && <p className="text-sm text-text-muted">{result.note}</p>}
      {result.ok && <span className="text-sm text-text-muted">Output</span>}
      <pre className="whitespace-pre-wrap wrap-anywhere">
        {result.error || JSON.stringify(result.output, null, JSON_INDENT)}
      </pre>
      <ol>
        {result.trace.map((step, index) => (
          <li key={index}>
            {Object.hasOwn(step, 'input') ? (
              <details>
                <summary className="cursor-pointer">
                  {step.name} · {step.status}
                </summary>
                <div className="grid gap-1 rounded bg-bg-sunken p-3">
                  <span>Input received</span>
                  <pre className="whitespace-pre-wrap wrap-anywhere">
                    {JSON.stringify(step.input, null, JSON_INDENT)}
                  </pre>
                  {Object.hasOwn(step, 'output') && (
                    <>
                      <span>Result</span>
                      <pre className="whitespace-pre-wrap wrap-anywhere">
                        {JSON.stringify(step.output, null, JSON_INDENT)}
                      </pre>
                    </>
                  )}
                </div>
              </details>
            ) : (
              <>
                {step.name} · {step.status}
              </>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
