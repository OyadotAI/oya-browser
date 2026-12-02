/**
 * What the new owner reads before taking a project over: what comes with it,
 * that the API key stays the same, and the connected accounts still billed to
 * the sender. Focus lands on the heading, never the button, so Enter cannot
 * accept it unread.
 */
'use client';

import { useEffect, useRef } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { busyRun, show } from './actions';
import { BILLING_PATH } from './constants';
import { ConnectedWarning } from './offer-panel';
import { acceptTransfer } from './transfer';
import type { PanelProps, TransferPreview } from './types';
import { dayText } from './view';

/** Props of a part that shows the preview. */
interface PreviewProps {
  /** The project under review. */
  p: TransferPreview;
}

/** The body: what moves, who pays, and the key warning, in 14px because it has to be read. */
function Terms({ p }: PreviewProps) {
  const from = p.fromEmail || 'The owner';
  return (
    <div className="space-y-3 text-sm leading-relaxed text-text-muted">
      <p>
        Its profiles, saved logins, playbooks, routines and history come with it. From now on, usage is billed to you.
      </p>
      <div className="flex gap-2 rounded-lg bg-yellow/10 px-3 py-2.5 text-yellow">
        <AlertTriangle aria-hidden className="mt-1 h-3.5 w-3.5 shrink-0" />
        <p className="break-words">
          <strong className="font-medium">The API key stays the same.</strong> {from} may still have it, and any service
          credentials they made keep working. Anyone with the key can use this project and its saved logins, and can see
          that you own it. Accept only from someone you trust.
        </p>
      </div>
      <p className="break-words">{from} stays on as an administrator. You can remove them in Control, Operations.</p>
    </div>
  );
}

/** Cancel, and Take over project; on a paid project for a free account, Upgrade plan instead. */
function Actions({ c, p }: PanelProps & PreviewProps) {
  const busy = c.ui.busy;
  const primary =
    'flex h-10 flex-1 items-center justify-center gap-2 rounded-lg bg-accent px-3 text-sm font-medium text-accent-foreground hover:bg-accent-hover disabled:opacity-50';
  return (
    <div className="flex gap-2 pt-1">
      <button
        type="button"
        disabled={busy}
        onClick={() => show(c, null)}
        className="h-10 rounded-lg border border-border px-4 text-sm text-text-muted hover:bg-text/5"
      >
        Cancel
      </button>
      {p.planRequired ? (
        <a href={BILLING_PATH} className={primary}>
          Upgrade plan
        </a>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => void busyRun(c, null, () => acceptTransfer(c))}
          className={primary}
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          Take over project
        </button>
      )}
    </div>
  );
}

/** The review of `c.ui.preview`. */
export default function ReviewPanel({ c }: PanelProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const p = c.ui.preview;
  if (!p) return null;
  return (
    <div className="space-y-4 p-5">
      <h3 ref={heading} tabIndex={-1} className="break-words text-sm font-semibold text-text focus:outline-none">
        Take over “{p.projectName}” from {p.fromEmail || 'its owner'}?
      </h3>
      <Terms p={p} />
      {p.planRequired && (
        <p className="text-sm text-text">
          This project is on a paid plan. Upgrade to take it over. Your code works until {dayText(p.expiresAt)}.
        </p>
      )}
      <ConnectedWarning names={p.connected}>
        It uses accounts {p.fromEmail || 'the owner'} connected: {p.connected.join(', ')}. They stay billed to them
        until you replace them in Settings.
      </ConnectedWarning>
      <Actions c={c} p={p} />
    </div>
  );
}
