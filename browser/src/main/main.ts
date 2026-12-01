/**
 * Oya Browser, Desktop browser with agent scripts built in.
 * Users run this on their machines. Connects to a deployed Oya server.
 * Multi-tab, persistent cookies, real browser, no extension install needed.
 *
 * Agent input uses browser-owned native keyboard and pointer operations.
 * External protocol connections terminate in Oya's native compatibility adapter.
 *
 * This file is the composition root and the only one that imports Electron at
 * runtime: it sets the process-wide flags that must precede `ready`, builds
 * each main-process service once into `ctx` (src/main/app/services.ts), and
 * wires Electron's events to them. See ARCHITECTURE.md.
 */
import { announceBookmarks } from './shell/bookmarks-bar.ts';
import electron, { type BrowserView, type WebFrameMain } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { applyTelemetryFlags } from '../anonymity/telemetry.ts';
import * as SentryMain from '@sentry/electron/main';
import { startSentry } from './app/sentry.ts';
import { STOCK_PERSONA } from '../shared/stock-persona.ts';
import { applyDNSLeakPrevention } from '../anonymity/proxy.ts';
import { AppNativeBackend, startAppNativeCdp } from './app/native-cdp.ts';
import { nativeDoorConfig } from './native-front-door/index.ts';
import { nativeSigninTestEnabled, startNativeSigninTest } from './app/native-signin-test.ts';
import { Passkeys, configurePasskeys } from './app/passkeys.ts';
import { startLocalMcp } from './local-mcp/index.ts';
/** Signing-bound WebAuthn group embedded by the build, empty for unsigned development. */
declare const __OYA_WEBAUTHN_GROUP__: string;
/** The Sentry DSN this build reports to (SENTRY_DSN at build time); empty in a build without one. */
declare const __OYA_SENTRY_DSN__: string;
import { MediaPermissions } from './app/media-permissions.ts';
import { NotificationPermissions } from './app/notification-permissions.ts';
import { CallGuard } from './app/call-guard.ts';
import { ScreenShare } from './app/screen-share.ts';
import { ScreenPicker, ShareIndicator } from './screen-share/index.ts';
import { SitePermissionStore } from './app/site-permissions.ts';
import { JsonFile } from './app/json-file.ts';
import { SessionTabs } from './tabs/session-tabs.ts';
import { SESSION_TABS_FILE, TAB_HEALTH_FILE } from './tabs/constants.ts';
import { TabHealthLog } from './tabs/tab-health.ts';
import { WindowBounds } from './shell/window-bounds.ts';
import { WINDOW_BOUNDS_FILE } from './shell/constants.ts';
import { Downloads, DownloadBubble, DOWNLOADS_FILE, closeDownloadOnlyTab, personMayUse } from './downloads/index.ts';
import { ExternalApps } from './app/external-apps.ts';
import { Notifications } from './notifications/index.ts';
import type { AppServices } from './app/services.ts';
import { ConfigStore } from './app/config-store.ts';
import { Persona } from './app/persona.ts';
import { DeepLinks } from './app/deep-links.ts';
import { DesktopSignIn } from './connection/desktop-sign-in.ts';
import { ModelSettings } from './connection/model-settings.ts';
import { AgentLauncher } from './local-mcp/index.ts';
import { Boot } from './app/boot.ts';
import { Lifecycle } from './app/lifecycle.ts';
import { Updater } from './app/updater.ts';
import {
  KEEP_RENDERING_SWITCHES,
  RELAY_TOKEN_BYTES,
  WORLD_NAME_BYTES,
  SITE_PERMISSIONS_FILE,
} from './app/constants.ts';
import { DesktopDialogs, dialogPresenter } from './dialogs/index.ts';
import { World, useFramePages, useStockWorld } from './native/index.ts';
import {
  useDebugChannel,
  useDebugApplication,
  useNativeMouse,
  inspectDebugMouseSurface,
} from './browser-debug/index.ts';
import { Observer } from './observe/observer.ts';
import { DesktopControl } from './control/control-state.ts';
import { Translator } from './translate/index.ts';
import { AgentTab } from './control/agent-tab.ts';
import { CookieSync, cookieSyncMark } from './sync/cookie-sync.ts';
import { Routines } from './routines/routines.ts';
import { PageDriver } from './actions/driver.ts';
import { Keyboard } from './input/keyboard.ts';
import { Mouse } from './input/mouse.ts';
import { LiveStream } from './connection/stream.ts';
import { CdpRelay } from './connection/cdp-relay.ts';
import { ControlSocket } from './connection/socket.ts';
import { CommandRunner } from './connection/commands.ts';
import { Mirror } from './mirror/mirror.ts';
import { LibraryImport } from './mirror/index.ts';
import { ChatgptAuth, Onboarding } from './chatgpt/index.ts';
import { ChatTabs } from './connection/chat-tabs.ts';
import { BrowserWindows } from './windows/index.ts';
import { IncognitoSession } from './incognito/index.ts';
import { type AnalysisResult } from './shell/control-shield.ts';
import type { ActionParams } from './shell/narration.ts';
import { BrowsingLibrary } from './library/index.ts';
import { Protection } from './tabs/protection.ts';
import { WorkerCoverage } from './tabs/workers.ts';
import { Recorder } from './recording/recorder.ts';
import { registerIpc } from './ipc/index.ts';
import { Governance, readGovernance } from './identity/governance.ts';

// First, as governance.js's import was: a malformed OYA_GOVERNANCE stops the browser before anything starts.
const governance = new Governance(readGovernance(process.env.OYA_GOVERNANCE));
/** Reject invalid listener credentials and bindings before opening windows or authenticating to a server. */
const nativeListener = nativeDoorConfig(process.env);

const { app, nativeImage } = electron;
const NATIVE_SIGNIN_TEST =
  process.argv.includes('--oya-native-signin-test') &&
  nativeSigninTestEnabled(app.isPackaged, process.argv, process.env);
const NATIVE_BROWSING = true;
// Branding must not move existing cookies, profiles, or saved settings.
const desktopUserDataPath = app.getPath('userData');
app.setName('Oya Browser');
app.setPath('userData', desktopUserDataPath);

if (process.env.OYA_USER_DATA_DIR) app.setPath('userData', path.resolve(process.env.OYA_USER_DATA_DIR));
if (NATIVE_SIGNIN_TEST) app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'oya-native-signin-')));
// Compatibility listeners terminate in browser-owned native operations.
const CDP_PORT = Number(process.env.OYA_REMOTE_DEBUGGING_PORT) || 0;
const CDP_RELAY_TOKEN = crypto.randomBytes(RELAY_TOKEN_BYTES).toString('hex');

// Prevent crashes from unhandled errors
process.on('uncaughtException', (err) => {
  console.error('[oya] Uncaught exception:', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[oya] Unhandled rejection:', (reason as Error | undefined)?.message || reason);
});

// Error reporting first, so a failure anywhere after this reaches us (off without a DSN, and when governed).
const reportsErrors = startSentry(SentryMain, {
  dsn: __OYA_SENTRY_DSN__,
  env: process.env,
  release: app.getVersion(),
  shellSession: () => electron.session.defaultSession,
});

/**
 * Widevine (DRM video: Netflix, Disney+) ships only in the castLabs Electron the desktop app is built on; the Linux
 * engine has no `components`. Read at runtime so one build serves both.
 */
const widevine: Electron.Components | undefined = electron.components;

// Apply telemetry + DNS leak prevention flags before app is ready
if (!NATIVE_SIGNIN_TEST) {
  applyTelemetryFlags(app, reportsErrors, Boolean(widevine));
  applyDNSLeakPrevention(app);
}

// Pages keep rendering while the window is hidden or covered (see KEEP_RENDERING_SWITCHES).
for (const name of KEEP_RENDERING_SWITCHES) app.commandLine.appendSwitch(name);

// Set dock icon on macOS (needed for dev mode, built app uses icon from package.json)
//
// icon_1024, a fixed size: the icon.png that was here was once a 6250x6250 master,
// and handing that to nativeImage decoded 156MB per representation (596MB of CG
// image data in the main process, for a dock icon). Never point this at a master.
/** The app's folder: the package root in development, the asar when packaged. Main runs bundled from out/main/. */
const APP_DIR = app.getAppPath();
if (process.platform === 'darwin') {
  const iconPath = path.join(APP_DIR, 'build', 'icon_1024.png');
  if (fs.existsSync(iconPath)) app.whenReady().then(() => app.dock?.setIcon(nativeImage.createFromPath(iconPath)));
}

// ─── The services, built once ───

const analyzerScript = fs.readFileSync(path.join(APP_DIR, 'scripts', 'analyzer.js'), 'utf8');
const ISOLATED_WORLD = 'w' + crypto.randomBytes(WORLD_NAME_BYTES).toString('hex');

// Every service, by name; each one reaches the others through it. The values
// come first; each service is added in turn, in the order the next one needs it.
const ctx = {
  electron,
  nativeBrowsing: NATIVE_BROWSING,
  appDir: APP_DIR,
  analyzerScript,
  isolatedWorld: ISOLATED_WORLD,
  cdpPort: CDP_PORT,
  relayToken: CDP_RELAY_TOKEN,
  // What the page said and fetched, collected in this process so an agent can read
  // it back without a CDP domain the page could detect (see src/main/observe/).
  observer: new Observer(),
  governance,
  workspace: null,
  chatAbort: null,
  chatRuns: new Map(),
  validationTabs: undefined,
} as AppServices;
ctx.config = new ConfigStore({ dir: () => app.getPath('userData'), safe: electron.safeStorage });
ctx.incognito = new IncognitoSession(ctx);
ctx.windows = new BrowserWindows(ctx);
ctx.passkeys = new Passkeys(ctx);
// Small per-state files beside config.json, named lazily: userData is reset before the app is ready.
const userFile = (name: string) => () => path.join(app.getPath('userData'), name);
ctx.sitePermissions = new SitePermissionStore(new JsonFile(userFile(SITE_PERMISSIONS_FILE)));
ctx.mediaPermissions = new MediaPermissions(ctx);
ctx.notificationPermissions = new NotificationPermissions(ctx);
ctx.callGuard = new CallGuard(ctx);
ctx.screenPicker = new ScreenPicker(ctx);
ctx.shareIndicator = new ShareIndicator(ctx);
// Every strip change re-sends the share chip, and drops a shared tab the moment it closes.
ctx.windows.tabEvents.subscribe(() => ctx.shareIndicator!.tabsChanged());
ctx.screenShare = new ScreenShare(ctx);
ctx.sessionTabs = new SessionTabs(ctx, new JsonFile(userFile(SESSION_TABS_FILE)));
ctx.windowBounds = new WindowBounds(ctx, new JsonFile(userFile(WINDOW_BOUNDS_FILE)));
ctx.tabHealthLog = new TabHealthLog(ctx, new JsonFile(userFile(TAB_HEALTH_FILE)));
// A GPU or audio process that dies blanks pages or stops their sound with no tab event: the log keeps it.
app.on('child-process-gone', (_event, details) => ctx.tabHealthLog!.processGone(details));
// Every strip change, from any window, schedules a save of the session.
ctx.windows.tabEvents.subscribe(() => ctx.sessionTabs!.changed());
ctx.externalApps = new ExternalApps(ctx);
ctx.notifications = new Notifications({
  partition: () => ctx.persona.partitionName(),
  changed: () => ctx.shell.send('notifications-changed', null),
});
ctx.dialogs = new DesktopDialogs(
  (page) => (ctx.agentTab ? personMayUse(ctx, page) : ctx.control.snapshot().interactive),
  dialogPresenter(ctx),
  (message, url) => ctx.notifications.add(message, url),
);
ctx.protection = new Protection(ctx);
electron.ipcMain.on(STOCK_PERSONA.CHANNEL, (event) => {
  event.returnValue = ctx.protection.stockSource(event.sender.session);
});
useFramePages((frame) => electron.webContents.fromFrame(frame as Electron.WebFrameMain) ?? undefined);
useStockWorld(electron.ipcMain);
useDebugChannel(electron.ipcMain);
useDebugApplication({
  name: () => electron.app.getName(),
  version: () => electron.app.getVersion(),
  engine: () => process.versions.electron,
});
useNativeMouse(
  (view) => {
    const window = electron.BrowserWindow.fromWebContents(view.webContents);
    if (!window || window.isDestroyed()) throw Error('The owned Oya window is no longer available.');
    return {
      window,
      ...inspectDebugMouseSurface(window, view, ctx.shield?.view ?? null),
      activate: () => electron.app.focus({ steal: true }),
    };
  },
  path.resolve(__dirname, '../native/owned-pointer.node'),
);

ctx.workers = new WorkerCoverage(ctx, () => app.getPath('userData'));
ctx.persona = new Persona(ctx);
app.once('will-quit', () => ctx.persona.disposeStorage());
ctx.library = new BrowsingLibrary(ctx);
ctx.libraryImport = new LibraryImport(ctx);
ctx.library.changed = () => announceBookmarks(ctx);
ctx.downloads = new Downloads(ctx, new JsonFile(userFile(DOWNLOADS_FILE)));
ctx.downloadBubble = new DownloadBubble(ctx);
ctx.downloads.changed = () => (announceBookmarks(ctx), ctx.downloadBubble.announce());
ctx.downloads.listedFrom = (id, contents) => ctx.downloadBubble.began(id, contents);
ctx.downloads.started = (contents) => closeDownloadOnlyTab(ctx, contents);
ctx.downloads.mayAutoSave = (contents) => personMayUse(ctx, contents);
ctx.recorder = new Recorder(ctx);
ctx.socket = new ControlSocket(ctx);
ctx.commands = new CommandRunner(ctx);
ctx.deepLinks = new DeepLinks(ctx);
ctx.desktopSignIn = new DesktopSignIn(ctx);
ctx.modelSettings = new ModelSettings(ctx);
app.once('will-quit', () => ctx.modelSettings.cancel());
ctx.agentLauncher = new AgentLauncher(electron.shell);
app.once('will-quit', () => ctx.agentLauncher.dispose());
app.once('will-quit', () => ctx.desktopSignIn.cancel());
ctx.routines = new Routines(ctx);
ctx.translation = new Translator(ctx, () => ctx.windows?.each((scope) => scope.tabs.sendTabList()));
ctx.world = new World({ analyzerScript, worldName: ISOLATED_WORLD });
ctx.agentTab = new AgentTab(ctx, () => {
  ctx.passkeys.sync();
  ctx.dialogs.controlChanged();
  // A claim takes the tab from the person: its translation is undone before the agent reads it.
  void ctx.translation.sync().catch(() => console.warn('[translation] original page restoration required'));
  ctx.windows?.each((scope) => {
    scope.shield.sync();
    scope.findBar.sync();
    scope.tabs.sendTabList();
  });
});
/**
 * Runs each control-change step on its own. One that threw (a tab gone mid-update) used to skip the
 * shield after it and fail the server message that carried the change, which ended the session.
 */
function eachAlone(steps: Array<() => void>): void {
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      console.error('[control] a control-change step failed:', error);
    }
  }
}
/** Keeps each chat in flight in its tab across a dropped socket. */
const chatTabs = new ChatTabs(ctx);
ctx.control = new DesktopControl({
  send: (message) => ctx.socket.send(message),
  changed: (state) =>
    eachAlone([
      () => (chatTabs.note(), ctx.agentTab.sync(state), chatTabs.restore()),
      () => ctx.passkeys.sync(),
      () => void ctx.translation.sync().catch(() => console.warn('[translation] original page restoration required')),
      () => ctx.dialogs.controlChanged(),
      () => ctx.shield.controlChanged(state),
      () => ctx.windows?.each((scope) => scope.findBar.sync()),
    ]),
});
ctx.cookies = new CookieSync({
  mark: cookieSyncMark(ctx),
  session: () => ctx.persona.session(),
  send: (payload) => ctx.socket.send(payload),
  open: () => ctx.socket.isOpen(),
  ready: () => ctx.socket.ready,
});
ctx.relay = new CdpRelay({
  backend: new AppNativeBackend(ctx),
  socket: ctx.socket,
  allowed: () =>
    !!ctx.nativeBrowsing &&
    ctx.socket.ready &&
    ctx.socket.isOpen() &&
    ctx.control.connected &&
    !ctx.control.busy &&
    !ctx.control.localHeld &&
    ctx.control.state.mode === 'agent',
});
ctx.mirror = new Mirror(ctx);
ctx.chatgpt = new ChatgptAuth(ctx);
ctx.onboarding = new Onboarding(ctx);
app.once('will-quit', () => ctx.onboarding.reset());
ctx.stream = new LiveStream(ctx);
ctx.actions = new PageDriver({
  config: ctx.config,
  navigate: (url) => ctx.tabs.navigateActive(url),
  // The agent's own tab while control is scoped to it; the active one otherwise.
  getActiveView: () => ctx.agentTab.view(),
  diagnosticGuard: (view) => {
    if (ctx.agentTab.view() !== view || ctx.control.snapshot().interactive)
      throw Error('Browser lane or control ownership changed');
  },
  pullCookiesFor: (url) => ctx.cookies.pullCookiesFor(url),
  injectScripts: (view) => ctx.protection.injectScripts(view),
  worldEval: <T>(view: Parameters<World['evaluate']>[0], expression: string, frame?: WebFrameMain) =>
    ctx.world.evaluate<T>(view, expression, { frame }),
  sendResult: (id, ok, data, error, code) => ctx.commands.sendResult(id, ok, data, error, code),
  createTab: (url, activate) => ctx.agentTab.opened(ctx.tabs.createTab(url, activate && ctx.agentTab.following())),
  closeTab: (id) => ctx.tabs.closeTab(id),
  requireHumanControl: () => ctx.shield.requireHumanControl(),
  // The page a command drives is a tab's BrowserView.
  analysisStarted: (view) => ctx.shield.analysisStarted(view as BrowserView),
  analysisFinished: (view, raw) => ctx.shield.analysisFinished(view as BrowserView, raw as AnalysisResult | null),
  narrate: (view, action, params) =>
    ctx.shield.acting(view as BrowserView, action, params as ActionParams | undefined).catch(() => {}),
  tabs: () => ctx.tabs.list,
  activeTabId: () => ctx.agentTab.tabId(),
  keyboard: new Keyboard(process.platform),
  mouse: new Mouse(),
});

// ─── Events ───

// Windows and Linux deliver the link as an argv entry to a second launch;
// without the single-instance lock that launch becomes a second browser with
// its own session, and the cookies land in the wrong place.
if (NATIVE_SIGNIN_TEST) {
  app.whenReady().then(() => startNativeSigninTest(electron));
  app.on('window-all-closed', () => app.quit());
} else {
  if (!app.requestSingleInstanceLock()) app.quit();
  else app.on('second-instance', (_event, argv) => ctx.deepLinks.onSecondInstance(argv));
  app.on('open-url', (event, url) => ctx.deepLinks.onOpenUrl(event, url));

  const lifecycle = new Lifecycle(ctx);
  ctx.updater = new Updater({ electron, shell: ctx.shell, beforeInstall: () => lifecycle.flushJar() });
  registerIpc(ctx);

  app.whenReady().then(async () => {
    // Installs the Widevine module on first launch, in the background: boot never waits on Google's servers.
    widevine?.whenReady().catch((error: unknown) => console.error('[oya] Widevine install failed:', error));
    configurePasskeys(app, __OYA_WEBAUTHN_GROUP__);
    // Shutdown and logout arrive here before the quit, so no call dialog ever holds them up.
    electron.powerMonitor.on('shutdown', () => ctx.callGuard.shutdown());
    await new Boot(ctx).run();
    startAppNativeCdp(ctx, nativeListener);
    ctx.localMcp = await startLocalMcp(ctx);
  });
  lifecycle.install();
}
