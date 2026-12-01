/**
 * The shell window: the local page that holds the toolbar, tab strip and dev
 * panel, with the tabs' views laid over it. Everything the main process tells
 * the shell goes through send().
 */
import path from 'node:path';
import type { Tab } from '../tabs/types.ts';
import { waitForChrome } from '../windows/index.ts';
import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  LoadFileOptions,
  WebContents,
  WebPreferences,
} from 'electron';
import type { AppServices } from '../app/services.ts';
import { redact } from '../../workflow/index.ts';
import { JSON_INDENT } from '../app/constants.ts';
import {
  WINDOW_SIZE,
  TRAFFIC_LIGHTS,
  SHELL_BACKGROUND,
  STRIP_OVERLAY,
  TAB_STRIP_HEIGHT,
  PANEL_WIDTH,
  DEV_LOG_MAX_CHARS,
} from './constants.ts';
import { holdStill, inContainer, stillWhileAway } from './hold-still.ts';
import type { SavedWindow } from './window-bounds.ts';
import { sendZoom } from './page-zoom.ts';

/** The services the shell window uses. */
type Deps = Pick<
  AppServices,
  | 'electron'
  | 'appDir'
  | 'config'
  | 'layout'
  | 'shortcuts'
  | 'shield'
  | 'tabs'
  | 'windows'
  | 'windowBounds'
  | 'incognito'
>;

/** The shell page's preload bridge (built to out/preload/), isolated from the page's own scripts. */
function shellWebPreferences(appDir: string): WebPreferences {
  return {
    preload: path.join(appDir, 'out', 'preload', 'index.js'),
    contextIsolation: true,
    nodeIntegration: false,
    backgroundThrottling: false,
  };
}

/** The strip's colours the caption buttons take, by theme. */
type Overlay = (typeof STRIP_OVERLAY)[keyof typeof STRIP_OVERLAY];

/**
 * Each platform's title bar, as Chrome draws it there: macOS gets an inset title bar with the traffic lights on the
 * tabs; Windows hides its title bar and menu bar and draws its caption buttons over the right of the tab strip.
 * Anything else keeps the system's own frame.
 */
const TITLE_BARS: Record<string, (overlay: Overlay) => BrowserWindowConstructorOptions> = {
  darwin: () => ({ titleBarStyle: 'hiddenInset', trafficLightPosition: TRAFFIC_LIGHTS }),
  win32: (overlay) => ({
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...overlay, height: TAB_STRIP_HEIGHT },
    autoHideMenuBar: true,
  }),
};

/** This platform's title bar options. */
function titleBar(platform: string, overlay: Overlay): BrowserWindowConstructorOptions {
  return Object.hasOwn(TITLE_BARS, platform) ? TITLE_BARS[platform](overlay) : { titleBarStyle: 'default' };
}

/** A shell whose window is open. */
interface OpenShell {
  /** The open window. */
  window: BrowserWindow;
}

/** A window just built, and the saved bounds it was built at. */
interface Opened {
  /** The new window. */
  win: BrowserWindow;
  /** The main window's saved bounds, or null when it opened at the default size. */
  placed: SavedWindow | null;
}

/** The window and whether it is showing web pages yet. */
export class ShellWindow {
  /** The BrowserWindow, once created. */
  window: BrowserWindow | null = null;
  /** False on the setup screen; true once pages are shown. */
  browsingMode = false;
  /** Metadata painted before a transfer; the live page still belongs to its source. */
  stagedTab?: Tab;
  /** Settles when the trusted shell document is loaded. */
  private loaded: Promise<unknown> = Promise.resolve();
  /** Secondary shells skip the app-start animation before their first paint. */
  private secondary = false;
  /** Wait for this window's real tab and toolbar, not an arbitrary animation delay. */
  painted(id: number): Promise<void> {
    return waitForChrome(this.window!, this.loaded, id);
  }
  /** The main-process services. */
  private readonly deps: Deps;

  /** `deps` is the main-process context (see src/main/main.ts). */
  constructor(deps: Deps) {
    this.deps = deps;
  }

  /** Whether the window exists and has not been destroyed. */
  alive(): this is OpenShell {
    return !!this.window && !this.window.isDestroyed();
  }

  /** Sends one message to the shell page, if it is still there. */
  send(channel: string, data?: unknown): void {
    if (this.alive()) this.window.webContents.send(channel, data);
  }

  /** Mirrors a control-socket message into the dev panel's log, secrets redacted. */
  devLog(direction: string, type: string, data: unknown): void {
    if (!this.alive()) return;
    const entry = { ts: Date.now(), dir: direction, type, data: JSON.stringify(redact(data), null, JSON_INDENT) };
    if (entry.data && entry.data.length > DEV_LOG_MAX_CHARS) {
      entry.data = entry.data.slice(0, DEV_LOG_MAX_CHARS) + '\n... (truncated)';
    }
    this.window.webContents.send('dev-log', entry);
  }

  /** Shell appearance is independent of the websites' preferred color scheme. */
  background(): string {
    return this.dark() ? SHELL_BACKGROUND.dark : SHELL_BACKGROUND.light;
  }

  /** The caption buttons' colours: the tab strip's, which is lighter graphite in an incognito window. */
  overlay(): Overlay {
    if (this.deps.tabs.privateSession) return STRIP_OVERLAY.incognito;
    return this.dark() ? STRIP_OVERLAY.dark : STRIP_OVERLAY.light;
  }

  /**
   * Repaints the window in the current theme: its background and, on Windows, its caption buttons. Both the system
   * theme and the person's own choice come through here, so the buttons never keep the old theme's colours.
   */
  repaint(): void {
    if (!this.alive()) return;
    this.window.setBackgroundColor(this.background());
    if (process.platform === 'win32') this.window.setTitleBarOverlay(this.overlay());
  }

  /** Loads the shell page in its theme, then readies the control shield. */
  private loadShellPage(win: BrowserWindow, secondary: boolean): void {
    this.secondary = secondary;
    void holdStill(win, inContainer()); // before the page loads, so its loops never start
    if (!inContainer()) stillWhileAway(win);
    const page = path.join(this.deps.appDir, 'out', 'renderer', 'index.html');
    this.loaded = win
      .loadFile(page, this.firstPaint())
      .then(() => this.alive() && this.deps.shield.prepare())
      .catch((error: Error) => this.loadFailed(error));
  }

  /** Closing a just-opened shell may abort its load; real startup failures remain visible in logs. */
  private loadFailed(error: Error): void {
    if (this.alive()) console.error('[oya] Shell could not load:', error.message);
  }

  /**
   * The shell page's address options: its theme and whether it is incognito ride in the query so the very first
   * paint is already in them (src/renderer/public/first-paint.js). Neither changes for the window's lifetime.
   */
  private firstPaint(): LoadFileOptions {
    const theme = this.dark() ? 'dark' : 'light';
    const incognito = {
      incognito: String(!!this.deps.tabs.privateSession),
      incognitoAvailable: String(this.deps.incognito.available()),
    };
    return { query: { theme, still: String(inContainer()), secondary: String(this.secondary), ...incognito } };
  }

  /** Whether the shell is dark: chosen so, or following a dark system. An incognito window always is. */
  private dark(): boolean {
    if (this.deps.tabs.privateSession) return true;
    const ui = this.deps.config.values.ui;
    return ui?.theme === 'dark' || (ui?.theme !== 'light' && this.deps.electron.nativeTheme.shouldUseDarkColors);
  }

  /** Opens the window and wires what it listens to. */
  create(hidden = false): void {
    this.deps.layout.width = Number(this.deps.config.values.ui?.panelWidth) || PANEL_WIDTH;
    const { win, placed } = this.open(hidden);
    this.deps.windows?.watch(this.deps as AppServices);
    this.loadShellPage(win, hidden);
    this.deps.shortcuts.install(win.webContents);
    this.lockToShellPage(win);
    this.followTheme();
    this.place(win, placed);
  }

  /** Builds the BrowserWindow, at the main window's saved bounds when there are any; returns it and them. */
  private open(hidden: boolean): Opened {
    const placed = this.remembered(hidden);
    const at = placed && { x: placed.x, y: placed.y, width: placed.width, height: placed.height };
    const win = (this.window = new this.deps.electron.BrowserWindow({ ...this.options(), ...at, show: !hidden }));
    return { win, placed };
  }

  /** Sizes the new window: filling a container, or as the main window was left. */
  private place(win: BrowserWindow, placed: SavedWindow | null): void {
    this.fitContainer(win);
    this.remember(win, placed);
  }

  /** The main window's saved bounds. Torn-off and new windows (`hidden`) keep the default, and a container never reads them: its viewport is fixed. */
  private remembered(hidden: boolean): SavedWindow | null {
    if (hidden || inContainer()) return null;
    return this.deps.windowBounds?.saved() ?? null;
  }

  /** Maximizes the main window if it closed maximized, and saves its bounds when it closes; never for other windows or in a container. */
  private remember(win: BrowserWindow, placed: SavedWindow | null): void {
    if (this.secondary || inContainer()) return;
    if (placed?.maximized) win.maximize();
    this.deps.windowBounds?.track(win);
  }

  /** In a container the window fills the virtual screen. */
  private fitContainer(win: BrowserWindow): void {
    if (inContainer()) win.maximize();
    win.on('resize', () => this.deps.layout.layoutActiveTab());
    // A full-screen page covers the window only while the window is full screen (layout.ts).
    win.on('enter-full-screen', () => this.deps.layout.layoutActiveTab());
    win.on('leave-full-screen', () => this.deps.layout.windowLeftFullScreen());
  }

  /** The window's construction options. */
  private options(): BrowserWindowConstructorOptions {
    const mac = process.platform === 'darwin';
    return {
      ...WINDOW_SIZE,
      icon: path.join(this.deps.appDir, 'build', mac ? 'icon.icns' : 'icon_1024.png'),
      ...titleBar(process.platform, this.overlay()),
      backgroundColor: this.background(),
      webPreferences: shellWebPreferences(this.deps.appDir),
    };
  }

  /**
   * The shell is a local page: it never navigates away or opens windows of its
   * own, and it is never zoomed. Its layout is in window pixels; Chromium
   * remembers a zoom per origin, so one left by an older build is undone here.
   */
  private lockToShellPage(win: BrowserWindow): void {
    const contents = win.webContents;
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('did-finish-load', () => this.shellLoaded(contents));
  }

  /** The shell page (re)loaded: undo any zoom on it, lay it out, and hand it the tabs and the shown page's zoom. */
  private shellLoaded(contents: WebContents): void {
    contents.setZoomLevel(0);
    this.deps.layout.layoutActiveTab();
    // A fast connection opens tabs while the page is still loading its scripts, and a late one misses that list.
    this.deps.tabs.sendTabList();
    sendZoom({ tabs: this.deps.tabs, shell: this }, false); // a reloaded toolbar has no zoom of its own to show
  }

  /** Repaints the window and tells the page when the system theme changes. */
  private followTheme(): void {
    const { nativeTheme } = this.deps.electron;
    const update = (): void => {
      this.repaint();
      this.send('shell-appearance', nativeTheme.shouldUseDarkColors);
    };
    nativeTheme.on('updated', update);
    this.window?.once('closed', () => nativeTheme.removeListener('updated', update));
  }
}
