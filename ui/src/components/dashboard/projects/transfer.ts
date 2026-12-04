/**
 * Handing a project to another account, from both sides: the owner makes a
 * one-time code (or cancels it), and whoever is sent the code reviews the
 * project and takes it over. The server's refusals are told in words that say
 * what to do next, and differently to each side.
 */
import { close, show } from './actions';
import { call, projectRequest } from './project-api';
import { loadProjects, openProject } from './session';
import type { Failure, PickerContext, Project, TakenProject, TransferOffer, TransferPreview } from './types';
import { dayText } from './view';

/** A refusal's words, by the server's code; `until` is the code's expiry where one is known. */
type Copy = Record<string, (until: string) => string>;

/** What the owner is told when making a code is refused. */
const OFFER_COPY: Copy = {
  desktop_connected: () =>
    'Log out of the Oya app first. An Oya desktop app is connected to this project. After the transfer, the new owner could control it. In the app, open your account and choose Log out, then try again.',
  not_found: () => 'This project no longer exists, or you no longer own it.',
  owner_unavailable: () => 'Couldn’t reach your account just now. Try again in a minute.',
};

/** What the new owner is told when a code is refused. */
const REVIEW_COPY: Copy = {
  desktop_connected: (until) =>
    `The owner’s Oya app is still connected. They need to log out of it before you can accept. Your code works until ${until}.`,
  plan_mismatch: (until) => `This project is on a paid plan. Upgrade to take it over. Your code works until ${until}.`,
  invalid_transfer: () => 'This code has expired or was cancelled. Ask the owner for a new one.',
  transfer_to_self: () => 'This is your own transfer code. Send it to the new owner.',
  not_found: () => 'This project no longer exists.',
  owner_unavailable: () => 'Couldn’t confirm plans just now. Try again in a minute. Your code still works.',
};

/** Runs `work`; a refusal with a known code is rethrown in `copy`'s words, keeping its code. */
async function told<T>(work: Promise<T>, copy: Copy, expiresAt?: number): Promise<T> {
  try {
    return await work;
  } catch (e) {
    const code = (e as Failure).code ?? '';
    if (!Object.hasOwn(copy, code)) throw e;
    throw Object.assign(new Error(copy[code](expiresAt ? dayText(expiresAt) : '')), { code });
  }
}

/** Makes a transfer code for the target and shows it once. */
export async function offerTransfer(c: PickerContext) {
  const target = c.ui.target as Project;
  const ask = projectRequest<TransferOffer>(c.session.token!, target.id, 'POST', {}, '/transfer');
  const offer = await told(ask, OFFER_COPY);
  c.patch({ offer, form: 'offer', copied: false });
  // The code exists and is on screen: a failed list refresh must not hide it behind an error.
  await loadProjects(c.session).catch(() => {});
}

/** Cancels the target's pending code and returns to its options. */
export async function cancelTransfer(c: PickerContext, target: Project) {
  await projectRequest(c.session.token!, target.id, 'DELETE', undefined, '/transfer');
  // The code is cancelled either way: a failed list refresh must not read as a failed cancel.
  await loadProjects(c.session).catch(() => {});
  show(c, 'manage', { ...target, pendingTransfer: undefined });
  c.session.toast('Transfer cancelled', 'success');
}

/** A POST of `{ code }` to a transfer route. */
const withCode = (code: string) => ({ method: 'POST', body: JSON.stringify({ code }) });

/** Looks up what a transfer code would hand over and shows it for review. */
export async function previewTransfer(c: PickerContext, code: string) {
  const ask = call<TransferPreview>(c.session.token!, '/auth/projects/transfer/preview', withCode(code));
  const preview = await told(ask, REVIEW_COPY);
  c.patch({ preview, form: 'review', error: '' });
}

/** Takes the reviewed project over, then opens it. */
export async function acceptTransfer(c: PickerContext) {
  const ask = call<TakenProject>(c.session.token!, '/auth/projects/transfer/accept', withCode(c.ui.secret.trim()));
  const taken = await told(ask, REVIEW_COPY, c.ui.preview?.expiresAt);
  close(c);
  c.session.toast(`You own ${taken.name}. If an AI connector uses this project, reconnect it.`, 'success');
  // The project is already theirs: a failure to open it must not read as a failed (and now unrepeatable) accept.
  await loadProjects(c.session)
    .then(() => openProject(c.session, taken.project))
    .catch(() => c.session.toast(`Pick ${taken.name} from your projects to open it.`, 'info'));
}

/** Copies the code on screen, or says to copy it by hand when the clipboard refuses. */
export async function copyCode(c: PickerContext) {
  try {
    await navigator.clipboard.writeText(c.ui.offer?.code ?? '');
    c.patch({ copied: true });
  } catch {
    c.patch({ error: 'Select the code above and copy it manually.' });
  }
}
