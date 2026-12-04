/**
 * A transfer code just made, shown once to be copied and sent to the new owner,
 * with the connected accounts that go with the project.
 */
'use client';

import { AlertTriangle, Check, Copy } from 'lucide-react';
import { show } from './actions';
import { FIELD_CLASS } from './constants';
import { copyCode } from './transfer';
import type { PanelProps } from './types';
import { dayText } from './view';

/** The accounts to name, and what to say about them. */
interface WarningProps {
  /** The connected accounts' names. */
  names: string[];
  /** The warning's words. */
  children: React.ReactNode;
}

/** The yellow warning naming the connected accounts that move with the project; nothing when there are none. */
export function ConnectedWarning({ names, children }: WarningProps) {
  if (!names.length) return null;
  return (
    <div className="flex gap-2 rounded-lg bg-yellow/10 px-3 py-2.5 text-xs leading-relaxed text-yellow">
      <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <p className="break-words">{children}</p>
    </div>
  );
}

/** The code in a read-only field, the accounts warning, Copy code, and Done back to the project's options. */
export default function OfferPanel({ c }: PanelProps) {
  const { offer, copied, target } = c.ui;
  if (!offer) return null;
  return (
    <div className="space-y-4 p-5">
      <p className="text-xs leading-relaxed text-text-muted">
        Send this code to the new owner. They paste it in Projects, Join with code. It works once, until{' '}
        {dayText(offer.expiresAt)}.
      </p>
      <input
        autoFocus
        readOnly
        aria-label="Transfer code"
        value={offer.code}
        onFocus={(e) => e.target.select()}
        className={`${FIELD_CLASS} font-mono`}
      />
      <ConnectedWarning names={offer.connected}>
        <strong className="font-medium">
          These connected accounts move with the project: {offer.connected.join(', ')}.
        </strong>{' '}
        The new owner can use them, and could read their keys. They stay billed to you. Remove any you don’t want to
        share before they accept.
      </ConnectedWarning>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => show(c, 'manage', target && { ...target, pendingTransfer: { expiresAt: offer.expiresAt } })}
          className="h-10 rounded-lg border border-border px-4 text-sm text-text-muted hover:bg-text/5"
        >
          Done
        </button>
        <button
          type="button"
          onClick={() => void copyCode(c)}
          className="flex h-10 flex-1 items-center justify-center gap-2 rounded-lg bg-accent text-sm font-medium text-accent-foreground hover:bg-accent-hover"
        >
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
          {copied ? 'Copied to clipboard' : 'Copy code'}
        </button>
      </div>
    </div>
  );
}
