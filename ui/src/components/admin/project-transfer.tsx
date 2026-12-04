/**
 * The projects a looked-up person owns, and an admin's transfer of one to
 * another account: the recipient found by email, a required reason, and a
 * confirmation that says what moves and that the owner is not asked.
 */
'use client';

import { useRef } from 'react';
import { ConnectedWarning } from '@/components/dashboard/projects/offer-panel';
import { BILLING_REASON_MAX } from './constants';
import { dayOf } from './model';
import { Table } from './parts';
import { useProjectTransfer, type ProjectTransfer } from './use-project-transfer';
import type { AdminState } from './use-admin';
import type { Found, OwnedProject } from './types';

/** A secondary button, as the billing controls use. */
const BUTTON =
  'h-8 rounded-md border border-border px-3 text-xs font-semibold text-text hover:border-accent disabled:opacity-50';

/** The project's name, with what would stop or change a transfer under it. */
function ProjectName({ p }: { /** The project. */ p: OwnedProject }) {
  return (
    <span className="flex flex-col">
      <span className="text-text">{p.name}</span>
      {p.desktop_connected && <span className="text-xs text-yellow">Desktop app connected</span>}
      {p.pending_transfer_expires_at && (
        <span className="text-xs text-text-dim">Code pending until {dayOf(p.pending_transfer_expires_at)}</span>
      )}
    </span>
  );
}

/** The recipient: an email and Find, then who was found and their plan. */
function Recipient({ t }: { /** The transfer. */ t: ProjectTransfer }) {
  const r = t.recipient;
  if (r.found)
    return (
      <p className="text-xs text-text">
        {r.found.profile.display_name || r.found.profile.email} · {r.found.profile.email} · Plan:{' '}
        {r.found.standing.plan}{' '}
        <button type="button" className="text-accent hover:underline" onClick={() => void r.search('')}>
          Change
        </button>
      </p>
    );
  return (
    <div className="flex flex-col gap-1">
      <label className="flex flex-col gap-1 text-xs text-text-muted">
        New owner’s email
        <input
          autoFocus
          value={r.email}
          onChange={(e) => r.setEmail(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void r.search()}
          className="h-9 rounded-md border border-border bg-bg px-2 text-sm text-text focus:border-accent focus:outline-none"
        />
      </label>
      <button type="button" className={`${BUTTON} self-start`} disabled={!!r.pending} onClick={() => void r.search()}>
        Find
      </button>
      {r.pending && (
        <p role="status" className="text-xs text-text-muted">
          Looking up {r.pending}…
        </p>
      )}
      {r.error && r.email && (
        <p role="alert" className="text-xs text-red">
          {/not found/i.test(r.error) ? `No account uses ${r.email}. They need to sign up first.` : r.error}
        </p>
      )}
    </div>
  );
}

/** What the admin is told before pressing Transfer project. */
function Terms({ t, owner }: { /** The transfer. */ t: ProjectTransfer; /** The owner. */ owner: Found }) {
  const to = t.recipient.found!;
  const p = t.panel.project!;
  const [from, them] = [owner.profile.email, to.profile.email];
  return (
    <div className="flex flex-col gap-2 text-xs leading-relaxed text-text-muted">
      <p className="text-sm font-semibold text-text">
        Transfer “{p.name}” to {them}?
      </p>
      <p>
        {from} is not asked and won’t be notified. They stay on as an administrator member, and {them} can remove them.
      </p>
      <p>
        Everything moves: profiles and their saved logins, playbooks, routines and history. Usage is billed to {them}{' '}
        from now on. The project’s API key doesn’t change.
      </p>
      <p>
        Only another transfer undoes this.
        {p.pending_transfer_expires_at && ` The transfer code ${from} made is cancelled.`}
      </p>
      <ConnectedWarning names={p.connected}>
        <strong className="font-medium">
          These connected accounts move with the project: {p.connected.join(', ')}.
        </strong>{' '}
        {them} can use them. They stay billed to {from} until they’re replaced in Settings.
      </ConnectedWarning>
      {to.standing.plan === 'free' && (
        <p className="rounded-lg bg-yellow/10 px-3 py-2.5 text-yellow">
          <strong className="font-medium">{them} is on the Free plan.</strong> The project keeps running, but new cloud
          browsers and agent steps stop at Free limits until they upgrade.
        </p>
      )}
    </div>
  );
}

/** The required reason, kept for the audit log. */
function Reason({ t }: { /** The transfer. */ t: ProjectTransfer }) {
  return (
    <label className="flex flex-col gap-1 text-xs text-text-muted">
      Reason (required)
      <input
        value={t.panel.reason}
        maxLength={BILLING_REASON_MAX}
        placeholder="e.g. Owner left the company, ticket #1234"
        onChange={(e) => t.patch({ reason: e.target.value })}
        className="h-9 rounded-md border border-border bg-bg px-2 text-sm text-text focus:border-accent focus:outline-none"
      />
    </label>
  );
}

/** Cancel, and Transfer project, stacked full width on small screens with the action last. */
function Buttons({
  t,
  close,
}: {
  /** The transfer. */ t: ProjectTransfer;
  /** Closes the panel. */ close: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
      <button type="button" className={BUTTON} onClick={close}>
        Cancel
      </button>
      <button
        type="button"
        className={`${BUTTON} border-red/40 text-red hover:border-red`}
        disabled={!t.ready}
        onClick={() => void t.submit()}
      >
        {t.panel.busy ? 'Transferring…' : 'Transfer project'}
      </button>
    </div>
  );
}

/** Why the transfer cannot go ahead yet: the recipient is the owner, or a desktop app is connected. */
function Blockers({ t, owner }: { /** The transfer. */ t: ProjectTransfer; /** The owner. */ owner: Found }) {
  const self = t.recipient.found?.profile.id === owner.profile.id;
  const desktop = t.panel.project?.desktop_connected;
  return (
    <>
      {self && (
        <p role="alert" className="text-xs text-red">
          That’s the current owner. Enter a different account.
        </p>
      )}
      {desktop && (
        <p role="alert" className="text-xs text-red">
          {owner.profile.email}’s Oya desktop app is connected to this project. Ask them to log out of it (in the app:
          account, then Log out), then try again.
        </p>
      )}
    </>
  );
}

/** The props of the open panel. */
interface PanelProps {
  /** The transfer. */ t: ProjectTransfer;
  /** The owner. */ owner: Found;
  /** Returns focus to the row's Transfer… button. */ back: () => void;
}

/** The open panel: recipient, then the terms, the reason and the buttons; Escape closes it. */
function TransferPanel({ t, owner, back }: PanelProps) {
  const close = () => (t.open(null), back());
  const other = t.recipient.found && t.recipient.found.profile.id !== owner.profile.id;
  return (
    <fieldset
      disabled={t.panel.busy}
      onKeyDown={(e) => e.key === 'Escape' && close()}
      className="flex flex-col gap-3 rounded-lg border border-border p-3"
    >
      <Recipient t={t} />
      <Blockers t={t} owner={owner} />
      {other && <Terms t={t} owner={owner} />}
      <Reason t={t} />
      {t.panel.error && (
        <p role="alert" className="text-xs text-red">
          {t.panel.error}
        </p>
      )}
      <Buttons t={t} close={close} />
    </fieldset>
  );
}

/** The person's owned projects, each with Transfer…, and the panel for the one being moved. */
export function OwnedProjects({
  s,
  p,
  changed,
}: {
  /** Admin actions. */ s: AdminState;
  /** The owner. */ p: Found;
  /** Refreshes the customer. */ changed: () => void;
}) {
  const t = useProjectTransfer(s, p, changed);
  const buttons = useRef<Record<string, HTMLButtonElement | null>>({});
  const open = t.panel.project;
  const rows = (p.projects ?? []).map((project) => [
    <ProjectName key="n" p={project} />,
    project.connected.join(', ') || '—',
    dayOf(project.created_at),
    <button
      key="t"
      ref={(el) => {
        buttons.current[project.id] = el;
      }}
      className={BUTTON}
      aria-label={`Transfer ${project.name}`}
      onClick={() => t.open(project)}
    >
      Transfer…
    </button>,
  ]);
  return (
    <div className="space-y-2">
      <h3 className="text-xs font-semibold text-text">Projects · owned</h3>
      {t.panel.done && (
        <p role="status" className="text-xs text-accent">
          {t.panel.done}
        </p>
      )}
      <Table
        head={['Project', 'Connected accounts', 'Created', '']}
        empty="This account owns no projects."
        rows={rows}
      />
      {open && <TransferPanel t={t} owner={p} back={() => buttons.current[open.id]?.focus()} />}
    </div>
  );
}
