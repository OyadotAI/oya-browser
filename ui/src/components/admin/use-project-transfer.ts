/**
 * An admin moving one of the looked-up person's projects to another account:
 * which project, the recipient found with a second person lookup (so the top
 * search and the selected customer stay as they are), the required reason, and
 * the request's outcome in words that say what to do next.
 */
import { useState } from 'react';
import { useLookup } from './use-lookup';
import type { AdminState } from './use-admin';
import type { Found, OwnedProject } from './types';

/** The panel's own state. */
interface Panel {
  /** The project being moved; null while no panel is open. */ project: OwnedProject | null;
  /** Why, for the audit log. */ reason: string;
  /** Whether the request is in flight. */ busy: boolean;
  /** The last failure, in words. */ error: string;
  /** The last success, in words. */ done: string;
}

/** The panel as it starts: closed. */
const CLOSED: Panel = { project: null, reason: '', busy: false, error: '', done: '' };

/** What each refusal says, by the server's code. */
const REFUSALS: Record<string, (owner: string) => string> = {
  desktop_connected: (owner) =>
    `${owner}'s Oya desktop app is connected to this project. Ask them to log out of it (in the app: account, then Log out), then try again.`,
  transfer_to_self: () => 'That’s the current owner. Enter a different account.',
  not_found: () => 'This project no longer exists, or it changed owner. Refresh the customer.',
};

/** What a refused request carries: the server's code and status; neither when the request never got an answer. */
interface Refusal {
  /** The server's code. */ code?: string;
  /** The HTTP status. */ status?: number;
}

/** Whether the transfer may have happened anyway: no answer, or a server or proxy failure after it could have committed. */
const unknownOutcome = (e: unknown) => !(e as Refusal)?.status || (e as Refusal).status! >= SERVER_ERROR;

/** The first HTTP status that is the server's fault rather than a refusal. */
const SERVER_ERROR = 500;

/** A failure in words: a known refusal, an outcome we could not confirm, or the server's own message. */
function failure(e: unknown, owner: string) {
  const code = (e as Refusal)?.code ?? '';
  if (Object.hasOwn(REFUSALS, code)) return REFUSALS[code](owner);
  if (unknownOutcome(e)) return 'Couldn’t confirm the transfer. Refreshing…';
  return `Couldn’t transfer: ${e instanceof Error ? e.message : String(e)}. Nothing changed. Try again.`;
}

/** Whether the admin may press Transfer project: a recipient who is not the owner, a reason, no desktop, idle. */
const canSubmit = (p: Panel, to: Found | null, owner: Found) =>
  Boolean(
    p.project && to && to.profile.id !== owner.profile.id && p.reason.trim() && !p.busy && !p.project.desktop_connected,
  );

/** The transfer panel's state and actions for `owner`'s projects; `changed` refreshes the customer. */
export function useProjectTransfer(s: AdminState, owner: Found, changed: () => void) {
  const recipient = useLookup(s.lookup, s.scope);
  const [panel, setPanel] = useState<Panel>(CLOSED);
  const patch = (next: Partial<Panel>) => setPanel((prev) => ({ ...prev, ...next }));
  // Each panel starts with no recipient, so a second project is never one click from the last one's recipient.
  const open = (project: OwnedProject | null) =>
    void (setPanel({ ...CLOSED, project, done: panel.done }), recipient.search(''));
  const submit = () => send(s, owner, panel, recipient.found, { patch, changed });
  return { panel, recipient, patch, open, ready: canSubmit(panel, recipient.found, owner), submit };
}

/** How a submit reports back. */
interface Report {
  /** Merges into the panel's state. */ patch: (next: Partial<Panel>) => void;
  /** Refreshes the customer. */ changed: () => void;
}

/** Sends the transfer; success closes the panel with a note, failure keeps the reason and says why. */
async function send(s: AdminState, owner: Found, p: Panel, to: Found | null, r: Report) {
  if (!p.project || !to) return;
  r.patch({ busy: true, error: '' });
  const request = { fromUserId: owner.profile.id, toUserId: to.profile.id, reason: p.reason.trim() };
  await s.transfer(p.project.id, request).then(
    () => moved(r, p.project!, owner, to),
    (e) => refused(r, e, owner),
  );
}

/** Closes the panel with what happened, and refreshes the customer so the project leaves their list. */
function moved(r: Report, project: OwnedProject, owner: Found, to: Found) {
  r.patch({
    ...CLOSED,
    done: `“${project.name}” now belongs to ${to.profile.email}. ${owner.profile.email} is an administrator member.`,
  });
  r.changed();
}

/** Says why it failed; an outcome that never got an answer refreshes, so the list shows the real owner. */
function refused(r: Report, e: unknown, owner: Found) {
  r.patch({ busy: false, error: failure(e, owner.profile.email) });
  if (unknownOutcome(e)) r.changed();
}

/** The panel's state, for its components. */
export type ProjectTransfer = ReturnType<typeof useProjectTransfer>;
