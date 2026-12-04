/**
 * What a tab listens to: its load state, its address, title and icon, windows
 * it tries to open, and its right-click menu. Wired once, when the tab is made,
 * along with its protection before the first page (tab-protector.ts).
 */
import { installPointerFocusFence } from '../input/index.ts';
import { privateSession } from '../native-contexts/index.ts';
import { isIncognito } from '../incognito/index.ts';
import type { AppServices } from '../app/services.ts';
import { watchContents } from '../observe/install.ts';
import { ERR_ABORTED } from './constants.ts';
import { wireHome } from './home.ts';
import { wireFavicon } from './favicon.ts';
import { TabProtector } from './tab-protector.ts';
import { rendererGone } from './tab-recovery.ts';
import { sendZoom } from '../shell/page-zoom.ts';
import { TabWindows, joinRecording, type TabWindowsDeps } from './tab-windows.ts';
import type { Tab, TabView } from './types.ts';

/** The services a tab's listeners use. */
export type TabEventsDeps = TabWindowsDeps &
  Pick<AppServices, 'shortcuts' | 'shield' | 'observer' | 'library' | 'agentTab'> &
  Partial<Pick<AppServices, 'tabHealthLog' | 'translation'>>;

/**
 * Makes view-source pages readable (forces the light theme). This text runs
 * in the page, so it is kept exactly as it has always been.
 */
export const VIEW_SOURCE_LIGHT = `
        document.documentElement.style.cssText = 'background:#fff!important;color:#000!important;color-scheme:light!important';
        document.body.style.cssText = 'background:#fff!important;color:#000!important';
        const s = document.createElement('style');
        s.textContent = '*, *::before, *::after { color-scheme: light !important; } body, html, .line-content, .line-number, td, tr, table { background-color: #fff !important; color: #000 !important; } a { color: #00e !important; }';
        document.head.appendChild(s);
      `;

/** Wires every listener a tab gets, and starts its protection. */
export class TabEvents {
  /** The tabs, the shell's shortcuts and shield, the recording and protection. */
  private readonly deps: TabEventsDeps;
  /** Protects each new tab before its first page. */
  private readonly protector: TabProtector;
  /** Windows the page opens, and its context menu. */
  private readonly windows: TabWindows;

  /** `deps` are the main-process services (see services.ts). */
  constructor(deps: TabEventsDeps) {
    this.deps = deps;
    this.protector = new TabProtector(deps);
    this.windows = new TabWindows(deps);
  }

  /** Wires every listener on a new tab; returns the promise that settles once it is protected (or given up on). */
  wire(tab: Tab): Promise<void> {
    this.wireState(tab);
    this.wireLibrary(tab);
    const tabReady = this.protector.protect(tab);
    this.wirePage(tab, tabReady);
    this.wireZoom(tab);
    this.wireFullScreen(tab);
    this.windows.wire(tab);
    return tabReady;
  }

  /** What comes before protection: recording, load state, failures, the start page and the icon, in that order. */
  private wireState(tab: Tab): void {
    this.wireRecording(tab);
    this.wireLoadState(tab);
    this.wireFailures(tab);
    this.wireRendererLoss(tab);
    // Read on each event, not now: `deps` resolves the tab's current window, which a tear-off changes.
    wireHome(() => this.deps.tabs, tab);
    wireFavicon(() => this.deps.tabs, tab);
    this.wireTranslation(tab);
    this.wireDestroyed(tab);
  }

  /**
   * A page the opener made follows its opener, as in Chrome: when the page on screen
   * sends it somewhere again (Preview clicked a second time) the tab comes forward rather
   * than reloading out of sight, and when the opener closes it (`w.close()`) it
   * leaves the strip.
   */
  private wireOpenedByPage(tab: Tab): void {
    const contents = tab.view.webContents;
    contents.on('did-start-navigation', ({ isMainFrame, initiator }) => {
      // Only the page the person is looking at may bring it forward: a background page cannot pull focus.
      const shown = this.deps.tabs.find(this.deps.tabs.activeTabId)?.view.webContents.mainFrame;
      const fromShown = !!shown && initiator?.top?.frameTreeNodeId === shown.frameTreeNodeId;
      if (isMainFrame && fromShown) this.deps.tabs.activateTab(tab.id);
    });
  }

  /**
   * A page that is gone takes its tab with it, however it went (the page closed itself, Electron
   * reaped it). Left listed, the tab had no page to read: the strip refresh and Reload both threw on it.
   */
  private wireDestroyed(tab: Tab): void {
    if (tab.openedByPage) this.wireOpenedByPage(tab);
    tab.view.webContents.once('destroyed', () => this.deps.tabs.closeTab(tab.id));
  }

  /** Translation: a new document drops the last one's, dom-ready reads the language, a finished load keeps translating. */
  private wireTranslation(tab: Tab): void {
    const translation = this.deps.translation;
    if (!translation) return;
    const contents = tab.view.webContents;
    contents.on('did-navigate', (_event, url) => translation.navigated(tab, url));
    contents.once('destroyed', () => translation.navigated(tab));
    contents.on('dom-ready', () => void translation.detect(tab));
    contents.on('did-finish-load', () => translation.loaded(tab));
  }

  /** Shortcuts, focus, and the loading / failed state the tab strip shows. */
  private wireLoadState(tab: Tab): void {
    const contents = tab.view.webContents;
    this.deps.shortcuts.install(contents);
    this.wirePointerFocus(tab);
    contents.on('did-start-loading', () => {
      // A tab that could not be protected keeps saying so: nothing it starts will load.
      if (tab.protection !== 'failed') tab.loadError = null;
      this.deps.tabs.sendTabList();
    });
    contents.on('did-stop-loading', () => this.deps.tabs.sendTabList());
  }

  /** Exempt only exact synchronous native pointer focus from the existing shield reclamation. */
  private wirePointerFocus(tab: Tab): void {
    installPointerFocusFence(
      tab.view.webContents,
      () => this.deps.agentTab.humanMay(tab.id),
      () => this.deps.shield.keepFocusOnShell(),
    );
  }

  /** Puts an error on the tab and stops its spinner. */
  private showTabError(tab: Tab, message: string): void {
    tab.navigationPending = false;
    tab.loadError = message;
    this.deps.tabs.sendTabList();
  }

  /** A dead renderer's recording channel died with it; forgotten, the reload's page arms a new one. */
  private wireRendererLoss(tab: Tab): void {
    tab.view.webContents.on('render-process-gone', () => this.deps.recorder.channels.forget(tab.view));
  }

  /** A page that could not load, or a renderer that died, is shown on the tab. */
  private wireFailures(tab: Tab): void {
    const failed = (message: string): void => this.showTabError(tab, message);
    tab.view.webContents.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
      if (!mainFrame || code === ERR_ABORTED) return;
      failed(`Page could not load: ${description}. Try Reload.`);
    });
    tab.view.webContents.on('render-process-gone', (_event, details) =>
      rendererGone(this.deps, tab, details.reason, failed),
    );
  }

  /** A finished load, the address, the title, and joining a recording in progress. */
  private wirePage(tab: Tab, tabReady: Promise<void>): void {
    const contents = tab.view.webContents;
    contents.on('did-finish-load', () => this.pageLoaded(tab.view));
    const updateUrl = (_e: unknown, u: string): void => this.deps.tabs.urlChanged(tab, u);
    contents.on('did-navigate', updateUrl);
    contents.on('did-navigate-in-page', (event, url, mainFrame) => mainFrame && updateUrl(event, url));
    // New tabs join an active recording before the user can interact with them; one never protected has nothing to record.
    tabReady.then(() => tab.protection === 'protected' && joinRecording(this.deps.recorder, tab.view));
    this.wireTitle(tab);
    // Agents read the observer (read_console), so an incognito page's console never reaches it.
    if (this.deps.observer && !isIncognito(contents.session)) watchContents(this.deps.observer, contents);
  }

  /**
   * A zoom the page asked for itself (Ctrl+wheel) reaches the address bar's chip.
   * Electron reports the request before the zoom settles, so the chip reads it a tick later.
   */
  private wireZoom(tab: Tab): void {
    tab.view.webContents.on('zoom-changed', () =>
      setImmediate(() => tab.id === this.deps.tabs.activeTabId && sendZoom(this.deps, true)),
    );
  }

  /** A video's full-screen button fills the window with the page. Read `layout` on each event: a tear-off moves the tab. */
  private wireFullScreen(tab: Tab): void {
    const contents = tab.view.webContents;
    contents.on('enter-html-full-screen', () => this.deps.layout.setFullScreen(contents, true));
    contents.on('leave-html-full-screen', () => this.deps.layout.setFullScreen(contents, false));
  }

  /** Native navigation drives outcome checks; each active recorder owns its native frame subscriptions. Not for incognito. */
  private wireRecording(tab: Tab): void {
    const contents = tab.view.webContents;
    if (isIncognito(contents.session)) return;
    contents.on('did-navigate', (_e, u) => this.deps.recorder.pageReached?.(tab.id, u));
    contents.on(
      'did-navigate-in-page',
      (_e, u, isMainFrame) => isMainFrame && this.deps.recorder.pageReached?.(tab.id, u),
    );
  }

  /**
   * The tab's title. A page with no <title> (about:blank) never fires
   * page-title-updated, and the tab kept the previous page's name; reading it
   * again on every load fixes that, since getTitle() falls back to the address.
   */
  private wireTitle(tab: Tab): void {
    const contents = tab.view.webContents;
    contents.on('page-title-updated', (_e, title) => this.deps.tabs.titleChanged(tab, title));
    contents.on('did-finish-load', () => this.deps.tabs.titleChanged(tab, contents.getTitle()));
  }

  /** Only successful main-frame visits enter the local library; subframes never replace the tab address. */
  private wireLibrary(tab: Tab): void {
    if (privateSession(tab.view.webContents.session)) return;
    const contents = tab.view.webContents;
    const visit = (): void => this.deps.library.visit(contents.getURL(), contents.getTitle());
    contents.on('did-finish-load', visit);
    contents.on('did-navigate-in-page', (_event, _url, mainFrame) => mainFrame && visit());
  }

  /** Loads the analyzer, and lightens view-source pages. */
  private pageLoaded(view: TabView): void {
    this.deps.protection.injectScripts(view, true);
    // A tab that could not be armed, or whose renderer died, joins the recording again here.
    joinRecording(this.deps.recorder, view);
    const currentUrl = view.webContents.getURL();
    if (currentUrl.startsWith('view-source:')) {
      view.webContents.executeJavaScript(VIEW_SOURCE_LIGHT, true).catch(() => {});
    }
  }
}
