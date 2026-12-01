/** Load the dashboard code editor when a builder opens a JavaScript function. */
import dynamic from 'next/dynamic';
import { useId } from 'react';
const CodeEditor = dynamic(() => import('@/components/ui/code-editor'), {
  ssr: false,
  loading: () => (
    <span role="status" className="p-3 text-sm text-text-muted">
      Loading editor…
    </span>
  ),
});

/** One source field shared by assistant event handlers and callable functions. */
interface Props {
  /** The current draft function body. */ value: string;
  /** Prevent edits when inspecting or saving an assistant. */ readOnly: boolean;
  /** Preserve the parent draft as the source of truth. */ onChange: (source: string) => void;
  /** Explain the input and return contract for a callable tool. */ help?: string;
}

/** Keep label, help, code and the keyboard focus outline together in either tab. */
export function ScriptField({ value, readOnly, onChange, help }: Props) {
  const id = useId();
  const label = 'JavaScript function body';
  return (
    <div className="grid min-w-0 gap-2">
      <span id={id}>{label}</span>
      {help && (
        <span id={id + '-help'} className="text-sm text-text-muted">
          {help}
        </span>
      )}
      <div className="h-48 min-w-0 overflow-hidden rounded-lg border border-border-control bg-bg focus-within:ring-2 focus-within:ring-accent [&_.cm-editor]:text-sm!">
        <CodeEditor
          language="javascript"
          value={value}
          label={label}
          labelledBy={id}
          describedBy={help ? id + '-help' : undefined}
          readOnly={readOnly}
          onChange={onChange}
        />
      </div>
    </div>
  );
}
