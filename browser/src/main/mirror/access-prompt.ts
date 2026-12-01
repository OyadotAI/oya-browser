/**
 * When macOS keeps another browser's files from Oya, the dialog that says what to do about it.
 * A line of text in the import panel was easy to miss and did not say the import would carry on,
 * so the person is asked directly, and Open Settings takes them to the one switch that fixes it.
 */
import type { MessageBoxOptions } from 'electron';
import type { AppServices } from '../app/services.ts';
import { OPEN_ACCESS_SETTINGS, NOT_NOW, FULL_DISK_ACCESS_PANE } from './constants.ts';
import { accountOf } from '../app/saved-accounts.ts';

/** The window to ask over, and the native dialog. */
type Deps = Pick<AppServices, 'electron' | 'shell'>;
/** The dialog's needs, plus the settings the waiting import is kept in. */
type WaitingDeps = Deps & Pick<AppServices, 'config'>;

/** The question; Not now is what Escape picks, so opening System Settings is a deliberate choice. */
const QUESTION: MessageBoxOptions = {
  type: 'warning',
  message: 'Allow Oya Browser to read your other browser',
  detail:
    "macOS keeps other browsers' data private, so the import could not read your logins. Click Open Settings, then turn on Oya Browser under Full Disk Access. If macOS asks, choose Quit & Reopen. Oya finishes the import as soon as it can read the files.",
  buttons: ['Open Settings', 'Not now'],
  ...{ defaultId: OPEN_ACCESS_SETTINGS, cancelId: NOT_NOW, noLink: true },
};

/** Whether the person chose to open the Full Disk Access setting. */
export async function askForAccess(deps: Deps): Promise<boolean> {
  const { dialog } = deps.electron;
  const win = deps.shell.window;
  const { response } = await (win ? dialog.showMessageBox(win, QUESTION) : dialog.showMessageBox(QUESTION));
  return response === OPEN_ACCESS_SETTINGS;
}

/**
 * An import kept waiting while the person allows Full Disk Access. It resumes when they come back
 * to Oya, or on the next launch when macOS made them quit and reopen for the access to take effect.
 */
export class WaitingImport {
  /** Settings, the dialog, and the shell that opens System Settings. */
  private readonly deps: WaitingDeps;
  /** Runs the import again (the mirror's run, not a re-import), leaving it waiting until the files can be read. */
  private readonly reimport: (sourceId?: string) => Promise<void>;
  /** Whether a come-back-to-Oya listener is already set, so returning resumes one import, not one per refusal. */
  private listening = false;

  /** `reimport` runs the import again once the files can be read. */
  constructor(deps: WaitingDeps, reimport: (sourceId?: string) => Promise<void>) {
    this.deps = deps;
    this.reimport = reimport;
  }

  /** Asks to allow access; on Open Settings, keeps `sourceId` waiting and opens the setting. */
  async ask(sourceId?: string): Promise<void> {
    if (!(await askForAccess(this.deps))) return;
    this.deps.config.merge({ pendingImport: sourceId || '', pendingImportAccount: accountOf(this.deps.config.values) });
    this.deps.config.save();
    void this.deps.electron.shell.openExternal(FULL_DISK_ACCESS_PANE);
    this.resumeOnReturn();
  }

  /** Resumes when the person comes back to Oya from System Settings. */
  private resumeOnReturn(): void {
    if (this.listening || !this.deps.electron.app) return;
    this.listening = true;
    this.deps.electron.app.once('did-become-active', () => {
      this.listening = false;
      void this.resume();
    });
  }

  /**
   * Whether an import is waiting for the account signed in now ('' is the default browser, so
   * presence is the test). One asked for by another account is forgotten: a sign-out and another
   * sign-in must never upload this machine's logins to an account that did not ask for them.
   */
  waiting(): boolean {
    const { pendingImport, pendingImportAccount } = this.deps.config.values;
    if (typeof pendingImport !== 'string') return false;
    if (pendingImportAccount === accountOf(this.deps.config.values)) return true;
    this.clear();
    return false;
  }

  /**
   * Runs the waiting import. It stays waiting until the files can be read (the mirror clears it then),
   * so coming back before macOS applied the access, or answering Not now to a second ask, loses nothing.
   */
  resume(): Promise<void> | undefined {
    if (!this.waiting()) return undefined;
    return this.reimport(this.deps.config.values.pendingImport || undefined);
  }

  /** Forgets the waiting import: the files were read, or the person started another import. */
  clear(): void {
    if (this.deps.config.values.pendingImport === undefined) return;
    this.deps.config.merge({ pendingImport: undefined, pendingImportAccount: undefined });
    this.deps.config.save();
  }
}
