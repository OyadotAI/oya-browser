/**
 * Unit tests for ShellWindow and the application menu: the theme, the dev
 * log's truncation and redaction, the locked shell page, and the page
 * commands that only act for a person in control.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ShellWindow } from '../../../../src/main/shell/window.ts';
import { installApplicationMenu } from '../../../../src/main/shell/menu.ts';
import { WindowBounds } from '../../../../src/main/shell/window-bounds.ts';
import { mainCtx, memoryFile } from '../../support/main-ctx.cjs';
import {
  SHELL_BACKGROUND,
  STRIP_OVERLAY,
  TAB_STRIP_HEIGHT,
  TRAFFIC_LIGHTS,
  WINDOW_SIZE,
} from '../../../../src/main/shell/constants.ts';

/** Runs `body` as if on `platform`, then puts the real one back. */
function onPlatform(platform: string, body: () => void): void {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    body();
  } finally {
    Object.defineProperty(process, 'platform', real);
  }
}

describe('ShellWindow', () => {
  let ctx: any;
  beforeEach(() => {
    ctx = mainCtx({ shell: ShellWindow });
  });

  it('follows the system theme unless the person chose one', () => {
    assert.equal(ctx.shell.background(), SHELL_BACKGROUND.light);
    ctx.electron.nativeTheme.shouldUseDarkColors = true;
    assert.equal(ctx.shell.background(), SHELL_BACKGROUND.dark);
    ctx.config.values.ui = { theme: 'light' };
    assert.equal(ctx.shell.background(), SHELL_BACKGROUND.light);
  });

  it('drops messages once the window is gone', () => {
    ctx.shell.send('x', 1);
    ctx.shell.create();
    ctx.shell.window.destroyed = true;
    ctx.shell.send('x', 1);
    assert.deepEqual(ctx.shell.window.webContents.messages, []);
  });

  it('truncates long dev-log entries and redacts secrets', () => {
    ctx.shell.create();
    ctx.shell.devLog(
      'in',
      'big',
      Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['n' + i, 'page words '.repeat(40)])),
    );
    ctx.shell.devLog('out', 'auth', { api_key: 'secret-key' });
    const [big, auth] = ctx.shell.window.webContents.sentOn('dev-log');
    assert.equal(big.data.length, 8000 + '\n... (truncated)'.length);
    assert.ok(big.data.endsWith('\n... (truncated)'));
    assert.ok(!auth.data.includes('secret-key'));
  });

  it('opens with the remembered panel width and never navigates away', () => {
    ctx.config.values.ui = { panelWidth: 420 };
    ctx.shell.create();
    assert.equal(ctx.layout.width, 420);
    const event = {
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
    };
    ctx.shell.window.webContents.emit('will-navigate', event);
    assert.equal(event.prevented, true);
    assert.deepEqual(ctx.shell.window.webContents.openHandler(), { action: 'deny' });
  });

  it('the primary window opens at its saved bounds and maximized', () => {
    ctx.windowBounds = new WindowBounds(ctx, memoryFile({ x: 40, y: 30, width: 900, height: 600, maximized: true }));
    ctx.shell.create();
    const { x, y, width, height } = ctx.shell.window.options;
    assert.deepEqual({ x, y, width, height }, { x: 40, y: 30, width: 900, height: 600 });
    assert.equal(ctx.shell.window.maximized, true);
  });

  it('lays the page out again when the window enters or leaves full screen', () => {
    ctx.shell.create();
    let layouts = 0;
    let left = 0;
    ctx.layout.layoutActiveTab = () => layouts++;
    ctx.layout.windowLeftFullScreen = () => left++;
    ctx.shell.window.emit('enter-full-screen');
    ctx.shell.window.emit('leave-full-screen');
    assert.deepEqual([layouts, left], [1, 1]);
  });

  it('a secondary window ignores saved bounds and never saves them', () => {
    const file = memoryFile({ x: 40, y: 30, width: 900, height: 600, maximized: true });
    ctx.windowBounds = new WindowBounds(ctx, file);
    ctx.shell.create(true);
    ctx.shell.window.emit('close');
    assert.equal(ctx.shell.window.options.width, WINDOW_SIZE.width);
    assert.equal(file.read().width, 900);
  });

  it('in a container the saved bounds are ignored and the window still fills the screen', () => {
    const file = memoryFile({ x: 40, y: 30, width: 900, height: 600, maximized: false });
    ctx.windowBounds = new WindowBounds(ctx, file);
    process.env.OYA_DOCKER = 'true';
    try {
      ctx.shell.create();
      ctx.shell.window.emit('close');
    } finally {
      delete process.env.OYA_DOCKER;
    }
    assert.equal(ctx.shell.window.options.width, WINDOW_SIZE.width);
    assert.equal(ctx.shell.window.maximized, true);
    assert.equal(file.read().width, 900);
  });

  it('undoes a zoom left on the shell, whose layout is in window pixels', () => {
    ctx.tabs = { sendTabList: () => {}, find: () => undefined };
    ctx.shell.create();
    const contents = ctx.shell.window.webContents;
    contents.zoomLevel = -1;
    contents.emit('did-finish-load');
    assert.equal(contents.zoomLevel, 0);
  });

  it('sends the tab list again once the shell page has loaded, so a script that loaded late still sees the tabs', () => {
    let sent = 0;
    ctx.tabs = { sendTabList: () => sent++, find: () => undefined };
    ctx.shell.create();
    ctx.shell.window.webContents.emit('did-finish-load');
    assert.equal(sent, 1);
  });

  it("a shell reload sends the shown tab's zoom, so the address bar's chip is never empty", () => {
    const page = { webContents: { getZoomLevel: () => 0.5, isDestroyed: () => false } };
    ctx.tabs = { sendTabList: () => {}, activeTabId: 3, find: () => ({ id: 3, view: page }) };
    ctx.shell.create();
    ctx.shell.window.webContents.emit('did-finish-load');
    assert.deepEqual(ctx.shell.window.webContents.sentOn('page-zoom'), [{ percent: 110, announce: false }]);
  });

  it('repaints when the system theme changes', () => {
    ctx.shell.create();
    ctx.electron.nativeTheme.shouldUseDarkColors = true;
    ctx.electron.nativeTheme.emit('updated');
    assert.equal(ctx.shell.window.background, SHELL_BACKGROUND.dark);
    assert.deepEqual(ctx.shell.window.webContents.sentOn('shell-appearance'), [true]);
  });

  it('on Windows the tabs take the title bar: no system title bar or menu bar, caption buttons on the strip', () => {
    onPlatform('win32', () => ctx.shell.create());
    const { titleBarStyle, titleBarOverlay, autoHideMenuBar } = ctx.shell.window.options;
    assert.equal(titleBarStyle, 'hidden');
    assert.deepEqual(titleBarOverlay, { ...STRIP_OVERLAY.light, height: TAB_STRIP_HEIGHT });
    assert.equal(autoHideMenuBar, true);
  });

  it('on macOS the title bar stays inset with the traffic lights on the tabs', () => {
    onPlatform('darwin', () => ctx.shell.create());
    const { titleBarStyle, trafficLightPosition, titleBarOverlay } = ctx.shell.window.options;
    assert.deepEqual(
      [titleBarStyle, trafficLightPosition, titleBarOverlay],
      ['hiddenInset', TRAFFIC_LIGHTS, undefined],
    );
  });

  it('elsewhere the window keeps the system frame', () => {
    onPlatform('linux', () => ctx.shell.create());
    assert.equal(ctx.shell.window.options.titleBarStyle, 'default');
    assert.equal(ctx.shell.window.options.titleBarOverlay, undefined);
  });

  it("Windows' caption buttons repaint in the strip's colours: light, dark, and graphite when incognito", () => {
    onPlatform('win32', () => {
      ctx.shell.create();
      ctx.config.values.ui = { theme: 'dark' };
      ctx.shell.repaint();
      assert.deepEqual(ctx.shell.window.overlay, STRIP_OVERLAY.dark);
      ctx.tabs.privateSession = {};
      ctx.shell.repaint();
      assert.deepEqual(ctx.shell.window.overlay, STRIP_OVERLAY.incognito);
    });
  });

  it('a repaint off Windows touches no caption buttons, which only Windows has', () => {
    onPlatform('darwin', () => {
      ctx.shell.create();
      ctx.shell.repaint();
    });
    assert.equal(ctx.shell.window.overlay, undefined);
  });
});

describe('application menu', () => {
  /** The installed menu's item with this id. */
  const item = (ctx, id) =>
    ctx.electron.Menu.installed.template.flatMap((m) => m.submenu || []).find((i) => i.id === id);

  it('runs page commands only for a person in control', () => {
    const ctx = mainCtx();
    let opened = 0;
    ctx.tabs = { createTab: () => opened++ };
    installApplicationMenu(ctx);
    item(ctx, 'browser-new-tab').click();
    ctx.control.state.interactive = false;
    item(ctx, 'browser-new-tab').click();
    assert.equal(opened, 1);
  });

  /** A shown page whose zoom the test can read. */
  function zoomablePage(ctx) {
    const page: any = { webContents: { zoomLevel: 0, isDestroyed: () => false } };
    page.webContents.getZoomLevel = () => page.webContents.zoomLevel;
    page.webContents.setZoomLevel = (level) => (page.webContents.zoomLevel = level);
    ctx.tabs = { activeTabId: 1, getActiveView: () => page, find: () => ({ id: 1, view: page }) };
    return page;
  }

  it('zooms the page, never the shell', () => {
    const ctx = mainCtx();
    const page = zoomablePage(ctx);
    installApplicationMenu(ctx);
    item(ctx, 'zoom-out').click();
    assert.ok(page.webContents.zoomLevel < 0);
    item(ctx, 'zoom-reset').click();
    item(ctx, 'zoom-in').click();
    assert.ok(page.webContents.zoomLevel > 0);
    ctx.tabs = { getActiveView: () => undefined, find: () => undefined };
    assert.doesNotThrow(() => item(ctx, 'zoom-in').click());
  });

  it('offers New Incognito Window only where the browser has incognito', () => {
    const ctx = mainCtx();
    installApplicationMenu(ctx);
    assert.equal(item(ctx, 'browser-new-incognito-window').accelerator, 'CmdOrCtrl+Shift+N');
    ctx.incognito = { available: () => false };
    installApplicationMenu(ctx);
    assert.equal(item(ctx, 'browser-new-incognito-window'), undefined);
  });

  it('runs a menu command in the window it was clicked in, not the last normal one', () => {
    const ctx = mainCtx();
    const opened: string[] = [];
    const clicked = { webContents: {} };
    const incognito = { agentTab: ctx.agentTab, tabs: { activeTabId: 1, createTab: () => opened.push('incognito') } };
    ctx.tabs = { createTab: () => opened.push('normal') };
    ctx.windows = { fromContents: (contents) => (contents === clicked.webContents ? incognito : undefined) };
    installApplicationMenu(ctx);
    item(ctx, 'browser-new-tab').click({}, clicked);
    item(ctx, 'browser-new-tab').click();
    assert.deepEqual(opened, ['incognito', 'normal']);
  });

  it('Find opens in the window the menu was clicked in, not the last normal one', () => {
    const ctx = mainCtx();
    const opened: string[] = [];
    const clicked = { webContents: {} };
    const incognito = {
      agentTab: ctx.agentTab,
      tabs: { activeTabId: 1 },
      findBar: { open: () => opened.push('incognito') },
    };
    ctx.findBar = { open: () => opened.push('normal') };
    ctx.windows = { fromContents: (contents) => (contents === clicked.webContents ? incognito : undefined) };
    installApplicationMenu(ctx);
    item(ctx, 'browser-find').click({}, clicked);
    item(ctx, 'browser-find').click();
    assert.deepEqual(opened, ['incognito', 'normal']);
  });

  it('View zoom items do nothing while an agent holds the shown tab', () => {
    const ctx = mainCtx();
    const page = zoomablePage(ctx);
    ctx.agentTab.humanMay = () => false;
    installApplicationMenu(ctx);
    item(ctx, 'zoom-in').click();
    assert.equal(page.webContents.zoomLevel, 0);
  });

  it('names the product in the menus', () => {
    const ctx = mainCtx();
    installApplicationMenu(ctx);
    const labels = JSON.stringify(ctx.electron.Menu.installed.template);
    assert.match(labels, /Quit Oya Browser/);
  });
});
