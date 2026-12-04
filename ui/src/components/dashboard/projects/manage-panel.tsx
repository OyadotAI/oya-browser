/**
 * An owned project's options: copy its API key, rename it, delete it.
 */
'use client';

import { ArrowRightLeft, Copy, KeyRound, Loader2, Pencil, Trash2 } from 'lucide-react';
import { busyRun, copyKey, show } from './actions';
import { cancelTransfer } from './transfer';
import { ACTION_CLASS } from './constants';
import type { TargetProps } from './types';
import { dayText, expiryText } from './view';

/** The key's prefix (with an ellipsis), or the project id when no key is listed, and when a listed key expires. */
function KeyHint({ c, target }: TargetProps) {
  const key = c.keys.find((k) => k.project === target.id);
  return (
    <p className="px-3 pb-3 pt-2 text-[11px] text-text-dim">
      <span className="font-mono">
        {key?.prefix || target.id}
        {key?.prefix && '…'}
      </span>
      {key && <span className="block pt-1">{expiryText(key.expires_at)}</span>}
    </p>
  );
}

/** A pending transfer code: until when it works, and the way to cancel it; nothing when there is none. */
function PendingTransfer({ c, target }: TargetProps) {
  if (!target.pendingTransfer) return null;
  return (
    <p className="mx-3 mb-2 rounded-lg bg-text/4 px-3 py-2.5 text-xs leading-relaxed text-text-muted">
      Transfer pending. Waiting for the new owner, until {dayText(target.pendingTransfer.expiresAt)}.{' '}
      <button
        disabled={c.ui.busy}
        onClick={() => void busyRun(c, target, () => cancelTransfer(c, target))}
        className="font-medium text-text underline underline-offset-2"
      >
        Cancel transfer
      </button>
    </p>
  );
}

/** Opens the transfer confirmation; says "New transfer code" while one is pending. */
function TransferRow({ c, target }: TargetProps) {
  return (
    <button
      disabled={c.ui.busy}
      aria-label={`Transfer ${target.name}`}
      onClick={() => show(c, 'transfer', target)}
      className={`${ACTION_CLASS} text-text-muted hover:text-text`}
    >
      <ArrowRightLeft className="h-4 w-4" />
      {target.pendingTransfer ? 'New transfer code' : 'Transfer project'}
    </button>
  );
}

/** The options for `target`. */
export default function ManagePanel({ c, target }: TargetProps) {
  const busy = c.ui.busy;
  return (
    <div className="p-2">
      <KeyHint c={c} target={target} />
      <PendingTransfer c={c} target={target} />
      <button
        data-management-action
        disabled={busy}
        aria-label={`Copy API key for ${target.name}`}
        onClick={() => void copyKey(c, target)}
        className={`${ACTION_CLASS} text-text-muted hover:text-text`}
      >
        <KeyRound className="h-4 w-4" />
        <span className="flex-1">Copy API key</span>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Copy className="h-3.5 w-3.5 text-text-dim" />}
      </button>
      <button
        disabled={busy}
        aria-label={`Rename ${target.name}`}
        onClick={() => show(c, 'rename', target)}
        className={`${ACTION_CLASS} text-text-muted hover:text-text`}
      >
        <Pencil className="h-4 w-4" />
        Rename project
      </button>
      <TransferRow c={c} target={target} />
      <div className="mx-3 my-2 border-t border-border" />
      <button
        disabled={busy}
        aria-label={`Delete ${target.name}`}
        onClick={() => show(c, 'delete', target)}
        className={`${ACTION_CLASS} text-red hover:bg-red/8 hover:text-red`}
      >
        <Trash2 className="h-4 w-4" />
        Delete project
      </button>
    </div>
  );
}
