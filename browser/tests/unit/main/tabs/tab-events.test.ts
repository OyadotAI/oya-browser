/**
 * Unit tests for the listeners every tab gets: load failures on the strip,
 * view-source lightening, popups versus new tabs, and recording hand-off.
 */
import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { TabManager } from '../../../../src/main/tabs/tabs.ts';
import { VIEW_SOURCE_LIGHT } from '../../../../src/main/tabs/tab-events.ts';
import { mainCtx, FakeBrowserView, FakePageContents } from '../../support/main-ctx.cjs';
import { flush } from '../../support/fakes.cjs';
import { incognitoSession } from '../../support/incognito.ts';
import { TAB_UNPROTECTED_DESKTOP, TAB_PROBE_MS, HOME_URL } from '../../../../src/main/tabs/constants.ts';

describe('tab events', () => {
  let ctx, tab;
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    ctx = mainCtx({ tabs: TabManager });
    tab = ctx.tabs.find(ctx.tabs.createTab('https://a.test/'));
  });
  afterEach(() => mock.timers.reset());

  it('creates tabs without reading a debugger and retains native navigation outcome checks', async () => {
    ctx.nativeBrowsing = true;
    ctx.electron.BrowserView = class extends FakeBrowserView {
      constructor(options) {
        super(options);
        Object.defineProperty(this.webContents, 'debugger', {
          get() {
            assert.fail('Tab lifecycle must not access internal CDP');
          },
        });
      }
    };
    const reached = [];
    ctx.recorder.pageReached = (...args) => reached.push(args);
    const native = ctx.tabs.find(ctx.tabs.createTab('https://native.test/'));
    await native.ready;
    native.view.webContents.emit('did-navigate', {}, 'https://native.test/next');
    native.view.webContents.emit('did-navigate-in-page', {}, 'https://native.test/frame', false);
    native.view.webContents.emit('did-navigate-in-page', {}, 'https://native.test/next#section', true);
    assert.deepEqual(reached, [
      [native.id, 'https://native.test/next'],
      [native.id, 'https://native.test/next#section'],
    ]);
    assert.equal(native.view.frameSessions, undefined);
  });

  it('zoom-changed on the shown tab sends once the level settles', () => {
    mock.timers.reset(); // this test also holds the settle tick
    mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
    ctx.tabs.activateTab(tab.id);
    const sent = () => ctx.shell.sentOn('page-zoom');
    const before = sent().length;
    tab.view.webContents.emit('zoom-changed', {}, 'in');
    tab.view.webContents.zoomLevel = 0.5;
    assert.equal(sent().length, before, 'not read before the zoom settles');
    mock.timers.tick(1);
    assert.deepEqual(sent().at(-1), { percent: 110, announce: true });
  });

  it("a page's HTML full screen reaches the layout on enter and on leave", () => {
    const calls = [];
    ctx.layout.setFullScreen = (contents, on) => calls.push([contents, on]);
    tab.view.webContents.emit('enter-html-full-screen');
    tab.view.webContents.emit('leave-html-full-screen');
    assert.deepEqual(calls, [
      [tab.view.webContents, true],
      [tab.view.webContents, false],
    ]);
  });

  it('zoom-changed on a background tab sends nothing', () => {
    mock.timers.reset(); // this test also holds the settle tick
    mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
    const other = ctx.tabs.find(ctx.tabs.createTab('https://c.test/'));
    ctx.tabs.activateTab(other.id);
    const before = ctx.shell.sentOn('page-zoom').length;
    tab.view.webContents.emit('zoom-changed', {}, 'in');
    mock.timers.tick(1);
    assert.equal(ctx.shell.sentOn('page-zoom').length, before);
  });

  it('shows a start-page tab, and its icon changes, in the window it was moved to, not the one it was made in', () => {
    const made = ctx.tabs;
    let owner = made;
    const forTab = (_tab, deps) => new Proxy(deps, { get: (d, key) => (key === 'tabs' ? owner : d[key]) });
    ctx.windows = { forTab, allocateTabId: () => 99 };
    const moved = made.find(made.createTab(HOME_URL));
    const shown = [];
    const lists = mock.fn();
    const local = { activeTabId: moved.id, showInShell: (t) => shown.push(t.id), sendTabList: lists };
    owner = new Proxy(made, { get: (t, key) => (Object.hasOwn(local, key) ? local[key] : Reflect.get(t, key)) });
    const oldShow = mock.method(made, 'showInShell', () => {});
    const oldLists = mock.method(made, 'sendTabList', () => {});
    moved.view.webContents.emit('did-start-navigation', { url: 'https://youtube.com/', isMainFrame: true });
    moved.favicon = 'data:image/png;base64,x';
    moved.view.webContents.emit('did-navigate', {}, 'https://youtube.com/');
    assert.deepEqual(shown, [moved.id]);
    assert.equal(moved.favicon, null);
    assert.equal(oldShow.mock.callCount() + oldLists.mock.callCount(), 0);
    assert.ok(lists.mock.callCount() > 0);
  });

  /** A tab whose setup answers each of `answers` in turn. */
  function tabWith(answers) {
    const reset = mock.method(ctx.protection, 'resetTabCDP', () => {});
    ctx.protection.setupTabCDP = async () => answers.shift();
    return { reset, opened: ctx.tabs.find(ctx.tabs.createTab('https://b.test/')) };
  }

  it('refuses to load a page in a tab whose protection fails twice, and says why on the tab', async () => {
    mock.method(console, 'error', () => {});
    const { reset, opened } = tabWith([false, false]);
    await opened.ready.catch(() => {});
    assert.deepEqual(opened.view.webContents.loaded, ['about:blank']);
    assert.equal(opened.protection, 'failed');
    assert.equal(opened.loadError, TAB_UNPROTECTED_DESKTOP);
    assert.equal(reset.mock.callCount(), 2);
  });

  it('keeps saying the tab is not protected when a load starts in it', async () => {
    mock.method(console, 'error', () => {});
    const { opened } = tabWith([false, false]);
    await opened.ready.catch(() => {});
    opened.view.webContents.emit('did-start-loading');
    assert.equal(opened.loadError, TAB_UNPROTECTED_DESKTOP);
    ctx.tabs.reloadTab(opened);
    assert.equal(opened.loadError, TAB_UNPROTECTED_DESKTOP, 'Reload wiped the reason');
  });

  it('loads the page once when the first attempt fails and the second succeeds', async () => {
    const errors = mock.method(console, 'error', () => {});
    const { reset, opened } = tabWith([false, true]);
    await opened.ready;
    assert.deepEqual(opened.view.webContents.loaded, ['about:blank', 'https://b.test/']);
    assert.equal(opened.protection, 'protected');
    assert.equal(reset.mock.callCount(), 1);
    assert.equal(errors.mock.callCount(), 1);
  });

  it('loads a healthy tab with no retry and no warning', async () => {
    const errors = mock.method(console, 'error', () => {});
    const { reset, opened } = tabWith([true]);
    await opened.ready;
    assert.deepEqual(opened.view.webContents.loaded, ['about:blank', 'https://b.test/']);
    assert.deepEqual([reset.mock.callCount(), errors.mock.callCount()], [0, 0]);
  });

  it('does not join a recording in a tab that was never protected', async () => {
    mock.method(console, 'error', () => {});
    const joined = mock.method(ctx.recorder, 'joinIfRecording', () => {});
    const { opened } = tabWith([false, false]);
    await opened.ready.catch(() => {});
    await flush();
    assert.equal(joined.mock.calls.filter((c) => c.arguments[0] === opened.view).length, 0);
  });

  it('shows a main-frame load failure on the tab', () => {
    tab.navigationPending = true;
    tab.view.webContents.emit('did-fail-load', {}, -105, 'NAME_NOT_RESOLVED', 'https://a.test/', true);
    assert.equal(tab.loadError, 'Page could not load: NAME_NOT_RESOLVED. Try Reload.');
    assert.equal(tab.navigationPending, false);
  });

  it('ignores aborted loads and subframe failures', () => {
    tab.view.webContents.emit('did-fail-load', {}, -3, 'ABORTED', 'https://a.test/', true);
    tab.view.webContents.emit('did-fail-load', {}, -105, 'X', 'https://ad.test/', false);
    assert.equal(tab.loadError, undefined);
  });

  it('shows a crashed renderer, and clears the error when loading starts again', () => {
    tab.view.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(tab.loadError, 'Page renderer stopped (crashed). Reload to recover.');
    tab.view.webContents.emit('did-start-loading');
    assert.equal(tab.loadError, null);
  });

  /** The person clicks Reload on a page that never answers, and the wait runs out. */
  async function reloadHung() {
    tab.view.webContents.probeImpl = () => new Promise(() => {});
    const done = ctx.tabs.reloadActivePage();
    await flush();
    mock.timers.tick(TAB_PROBE_MS);
    await done;
  }

  it('reloads the page the person recovered once its renderer is gone, with no crash message, while a tab sharing it says it stopped', async () => {
    const peer = ctx.tabs.find(ctx.tabs.createTab('https://a.test/other'));
    ctx.tabs.activateTab(tab.id);
    await reloadHung();
    assert.deepEqual(tab.view.webContents.calls, ['probe', 'crash'], 'no reload before the renderer is gone');
    tab.view.webContents.emit('render-process-gone', {}, { reason: 'killed' });
    peer.view.webContents.emit('render-process-gone', {}, { reason: 'killed' });
    assert.deepEqual(tab.view.webContents.calls, ['probe', 'crash', 'reload']);
    assert.equal(tab.loadError, null);
    assert.equal(peer.loadError, 'Page renderer stopped (killed). Reload to recover.');
  });

  it('still shows a real crash after a recovery', async () => {
    await reloadHung();
    tab.view.webContents.emit('render-process-gone', {}, { reason: 'killed' });
    tab.view.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(tab.loadError, 'Page renderer stopped (crashed). Reload to recover.');
  });

  it('logs a page that did not answer a Reload before its renderer is ended', async () => {
    const events = [];
    ctx.tabHealthLog = { record: (_tab, event, reason) => events.push([event, reason]) };
    await reloadHung();
    tab.view.webContents.emit('render-process-gone', {}, { reason: 'killed' });
    assert.deepEqual(events, [
      ['probe-failed', undefined],
      ['gone', 'killed'],
    ]);
  });

  it('lightens view-source pages and loads the analyzer on every page', () => {
    const run = mock.method(tab.view.webContents, 'executeJavaScript', async () => {});
    const inject = mock.method(ctx.protection, 'injectScripts', async () => {});
    tab.view.webContents.url = 'view-source:https://a.test/';
    tab.view.webContents.emit('did-finish-load');
    assert.equal(inject.mock.callCount(), 1);
    assert.deepEqual(run.mock.calls[0].arguments, [VIEW_SOURCE_LIGHT, true]);
  });

  it('opens target=_blank links as tabs and lets sign-in popups be windows in the same partition', () => {
    tab.view.webContents.session = { privateContext: true };
    const handler = tab.view.webContents.openHandler;
    assert.deepEqual(handler({ url: 'https://b.test/', features: '' }), { action: 'deny' });
    assert.equal(ctx.tabs.list.length, 2);
    const popup = handler({ url: 'https://accounts.google.com/o/oauth2', features: '' });
    assert.equal(popup.action, 'allow');
    assert.deepEqual(popup.overrideBrowserWindowOptions, {
      width: 500,
      height: 700,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: true,
        preload: path.join(ctx.appDir, 'out', 'preload', 'recording.js'),
        additionalArguments: ['--oya-stock-persona'],
        session: tab.view.webContents.session,
      },
    });
  });

  it('never opens a file: address a page asked for in a new tab: the app, unlike the page, would be allowed to read it', () => {
    const handler = tab.view.webContents.openHandler;
    for (const url of ['file:///etc/passwd', ' FILE:///etc/passwd', 'view-source:file:///etc/passwd']) {
      assert.deepEqual(handler({ url, features: '' }), { action: 'deny' }, url);
    }
    assert.equal(ctx.tabs.list.length, 1);
  });

  it('opens a form posted into a new window with its body and referrer, not a bare GET', async () => {
    const postBody = {
      data: [{ type: 'rawData', bytes: Buffer.from('SAMLResponse=abc') }],
      contentType: 'application/x-www-form-urlencoded',
    };
    const referrer = { url: 'https://a.test/portal', policy: 'strict-origin-when-cross-origin' };
    tab.view.webContents.openHandler({ url: 'https://sso.test/saml', features: '', referrer, postBody });
    const opened = ctx.tabs.list.at(-1);
    await opened.ready;
    assert.deepEqual(opened.view.webContents.loadOptions, [
      {
        httpReferrer: referrer,
        postData: postBody.data,
        extraHeaders: 'Content-Type: application/x-www-form-urlencoded',
      },
    ]);
  });

  it("sends a multipart form's boundary with its content type", async () => {
    const postBody = {
      data: [{ type: 'rawData', bytes: Buffer.from('x') }],
      contentType: 'multipart/form-data',
      boundary: 'b1',
    };
    tab.view.webContents.openHandler({ url: 'https://sso.test/', features: '', referrer: { url: '' }, postBody });
    const opened = ctx.tabs.list.at(-1);
    await opened.ready;
    assert.equal(opened.view.webContents.loadOptions[0].extraHeaders, 'Content-Type: multipart/form-data; boundary=b1');
    assert.equal(opened.view.webContents.loadOptions[0].httpReferrer, undefined, 'an empty referrer is not sent');
  });

  it('protects every popup the page creates, and puts it on the tab list', () => {
    const protect = mock.method(ctx.protection, 'protectPopup', () => {});
    const adopt = mock.method(ctx.tabs, 'adoptWindow', () => 2);
    tab.view.webContents.emit('did-create-window', { id: 'popup' }, { url: 'https://accounts.google.com/' });
    assert.deepEqual(protect.mock.calls[0].arguments, [{ id: 'popup' }]);
    assert.deepEqual(adopt.mock.calls[0].arguments, [{ id: 'popup' }]);
  });

  it('joins a sign-in popup to a recording in progress', () => {
    mock.method(ctx.protection, 'protectPopup', () => {});
    const join = mock.method(ctx.recorder, 'joinIfRecording', async () => {});
    const popup = { webContents: tab.view.webContents, on() {} };
    tab.view.webContents.emit('did-create-window', popup, { url: 'https://accounts.google.com/' });
    assert.equal(join.mock.calls.at(-1).arguments[0], ctx.tabs.list.at(-1).view);
    assert.equal(ctx.tabs.list.at(-1).window, popup);
  });

  it('arms a page again after its renderer died, on the reload that recovers it', async () => {
    await tab.setup;
    const forget = mock.method(ctx.recorder.channels, 'forget', () => {});
    const join = mock.method(ctx.recorder, 'joinIfRecording', async () => {});
    tab.view.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.deepEqual(forget.mock.calls[0].arguments, [tab.view]);
    tab.view.webContents.emit('did-finish-load');
    assert.deepEqual(join.mock.calls.at(-1).arguments, [tab.view]);
  });

  it('keeps a named window that asked for a size a window, because the page sized it', () => {
    const before = ctx.tabs.list.length;
    const decision = tab.view.webContents.openHandler({
      url: 'https://vendor.example.com/sso',
      features: 'width=500,height=600',
      frameName: 'vendorWin',
    });
    assert.equal(decision.action, 'allow');
    assert.equal(decision.createWindow, undefined);
    assert.equal(ctx.tabs.list.length, before, 'no tab is opened behind its back');
  });

  it('keeps a blank window the page fills itself, so window.open does not return null', () => {
    const before = ctx.tabs.list.length;
    const decision = tab.view.webContents.openHandler({ url: 'about:blank', features: '', frameName: '_blank' });
    assert.equal(decision.action, 'allow');
    assert.equal(ctx.tabs.list.length, before, 'no about:blank tab is left behind');
  });

  it('keeps a named blank window the page fills itself a window', () => {
    const decision = tab.view.webContents.openHandler({ url: '', features: '', frameName: 'preview' });
    assert.equal(decision.action, 'allow');
    assert.equal(decision.createWindow, undefined);
  });

  it('keeps a named sign-in popup a window', () => {
    const decision = tab.view.webContents.openHandler({
      url: 'https://accounts.google.com/o/oauth2',
      features: '',
      frameName: 'signin',
    });
    assert.equal(decision.action, 'allow');
    assert.equal(decision.createWindow, undefined);
  });

  describe('a named window with no size asked for', () => {
    const named = { url: 'https://preview.test/app', features: '', frameName: 'preview' };
    /** The page Electron makes for the opener, as createWindow receives it. */
    const childPage = () => new FakePageContents({ url: named.url });

    it('opens as a tab beside its opener, wrapping the page the opener holds', () => {
      const decision = tab.view.webContents.openHandler(named);
      const page = childPage();
      assert.equal(decision.action, 'allow');
      assert.equal(decision.createWindow({ webContents: page }), page);
      const opened = ctx.tabs.list.at(-1);
      assert.equal(ctx.tabs.list.length, 2);
      assert.equal(opened.view.webContents, page);
      assert.equal(opened.openerId, tab.id);
      assert.equal(ctx.tabs.activeTabId, opened.id);
    });

    it('leaves the page Electron is loading alone: no blank page, no second load', async () => {
      const page = childPage();
      tab.view.webContents.openHandler(named).createWindow({ webContents: page });
      await ctx.tabs.list.at(-1).ready;
      assert.deepEqual(page.loaded, []);
    });

    it('outlives the page that opened it, like any tab', () => {
      assert.equal(tab.view.webContents.openHandler(named).outlivesOpener, true);
    });

    it('leaves the strip when the page closes it', () => {
      const page = childPage();
      tab.view.webContents.openHandler(named).createWindow({ webContents: page });
      page.emit('destroyed');
      assert.equal(ctx.tabs.list.length, 1);
    });

    it('takes any tab off the strip when its page is destroyed, leaving none without a page', () => {
      const other = ctx.tabs.find(ctx.tabs.createTab('https://other.test/'));
      other.view.webContents.emit('destroyed');
      assert.equal(ctx.tabs.find(other.id), undefined);
      assert.ok(ctx.tabs.list.every((t) => t.view.webContents));
    });

    it('comes forward when the page on screen sends it somewhere again', () => {
      tab.view.webContents.mainFrame = { frameTreeNodeId: 1 };
      const page = Object.assign(childPage(), { mainFrame: { frameTreeNodeId: 9 } });
      tab.view.webContents.openHandler(named).createWindow({ webContents: page });
      ctx.tabs.activateTab(tab.id);
      page.emit('did-start-navigation', { isMainFrame: true, initiator: { top: tab.view.webContents.mainFrame } });
      assert.equal(ctx.tabs.activeTabId, ctx.tabs.list.at(-1).id);
    });

    it('is not pulled forward by a page in the background', () => {
      tab.view.webContents.mainFrame = { frameTreeNodeId: 1 };
      const page = Object.assign(childPage(), { mainFrame: { frameTreeNodeId: 9 } });
      tab.view.webContents.openHandler(named).createWindow({ webContents: page });
      const shown = ctx.tabs.find(ctx.tabs.createTab('https://other.test/'));
      shown.view.webContents.mainFrame = { frameTreeNodeId: 5 };
      page.emit('did-start-navigation', { isMainFrame: true, initiator: { top: tab.view.webContents.mainFrame } });
      assert.equal(ctx.tabs.activeTabId, shown.id);
    });

    it('stays where it is when it navigates itself', () => {
      const page = Object.assign(childPage(), { mainFrame: { frameTreeNodeId: 9 } });
      tab.view.webContents.openHandler(named).createWindow({ webContents: page });
      ctx.tabs.activateTab(tab.id);
      page.emit('did-start-navigation', { isMainFrame: true, initiator: { top: page.mainFrame } });
      page.emit('did-start-navigation', { isMainFrame: true, initiator: null });
      assert.equal(ctx.tabs.activeTabId, tab.id);
    });

    it('is closed when its protection fails, never left showing the page', async () => {
      mock.method(ctx.protection, 'setupTabCDP', async () => false);
      mock.method(console, 'error', () => {});
      const page = Object.assign(childPage(), { close: mock.fn() });
      tab.view.webContents.openHandler(named).createWindow({ webContents: page });
      await ctx.tabs.list.at(-1).setup;
      assert.equal(page.close.mock.callCount(), 1);
    });

    it('is closed, never shown or thrown, when its session is not protected', () => {
      const decision = tab.view.webContents.openHandler(named);
      mock.method(ctx.protection, 'assertSession', () => {
        throw new Error('unprotected');
      });
      mock.method(console, 'error', () => {});
      const page = Object.assign(childPage(), { close: mock.fn() });
      assert.equal(decision.createWindow({ webContents: page }), page);
      assert.equal(page.close.mock.callCount(), 1);
      assert.equal(ctx.tabs.list.length, 1);
    });

    it("stays the agent's when the agent's page opened it", () => {
      const handOff = mock.method(ctx.agentTab, 'handOff', () => {});
      tab.view.webContents.openHandler(named).createWindow({ webContents: childPage() });
      assert.deepEqual(handOff.mock.calls[0].arguments, [tab.id, ctx.tabs.list.at(-1).id]);
    });

    it("gets the opener's session and the tab preload", () => {
      const prefs = tab.view.webContents.openHandler(named).overrideBrowserWindowOptions.webPreferences;
      assert.equal(prefs.session, tab.view.webContents.session);
      assert.equal(prefs.preload, path.join(ctx.appDir, 'out', 'preload', 'recording.js'));
      assert.equal(prefs.backgroundThrottling, false);
    });

    it('never opens a file: address', () => {
      assert.deepEqual(tab.view.webContents.openHandler({ ...named, url: 'file:///etc/passwd' }), { action: 'deny' });
    });

    it('checks the session the page actually runs in', () => {
      const assertSession = mock.method(ctx.protection, 'assertSession', () => {});
      const page = childPage();
      page.session = { child: true };
      tab.view.webContents.openHandler(named).createWindow({ webContents: page });
      assert.equal(assertSession.mock.calls.at(-1).arguments[0], page.session);
    });
  });

  it('still turns an anonymous target=_blank into a tab', () => {
    const decision = tab.view.webContents.openHandler({
      url: 'https://example.test/page',
      features: '',
      frameName: '_blank',
    });
    assert.equal(decision.action, 'deny');
    assert.equal(ctx.tabs.list.at(-1).url, 'https://example.test/page');
  });

  it('shows a target=_blank tab, but keeps the page on screen for a Cmd- or middle-click', () => {
    const open = (disposition) =>
      tab.view.webContents.openHandler({ url: 'https://b.test/', features: '', disposition });
    open('foreground-tab');
    assert.equal(ctx.tabs.activeTabId, ctx.tabs.list.at(-1).id, 'a plain click shows the new tab');
    ctx.tabs.activateTab(tab.id);
    open('background-tab');
    assert.equal(ctx.tabs.activeTabId, tab.id, 'a background click stays on the page');
  });

  it('joins a recording once the tab is protected', async () => {
    const join = mock.method(ctx.recorder, 'joinIfRecording', () => {});
    await tab.setup;
    await flush();
    assert.deepEqual(join.mock.calls[0].arguments, [tab.view]);
  });

  it('does not record iframe history changes or replace the tab URL with them', () => {
    const visit = mock.method(ctx.library, 'visit');
    tab.view.webContents.emit('did-navigate-in-page', {}, 'https://frame.test/#private', false);
    assert.equal(tab.url, 'https://a.test/');
    assert.equal(visit.mock.callCount(), 0);
  });

  it('records a successful main-frame page in the library', () => {
    const visit = mock.method(ctx.library, 'visit');
    tab.view.webContents.url = 'https://a.test/finished';
    tab.view.webContents.emit('did-finish-load');
    assert.equal(visit.mock.calls[0].arguments[0], 'https://a.test/finished');
  });

  it('follows navigations and titles', () => {
    tab.view.webContents.emit('did-navigate', {}, 'https://a.test/2');
    tab.view.webContents.emit('did-navigate-in-page', {}, 'https://a.test/2#x', true);
    tab.view.webContents.emit('page-title-updated', {}, 'Two');
    assert.equal(tab.url, 'https://a.test/2#x');
    assert.equal(tab.title, 'Two');
  });

  it("drops the previous page's title when the new page has none", () => {
    tab.view.webContents.emit('page-title-updated', {}, 'Cordless drill');
    tab.view.webContents.url = 'about:blank';
    tab.view.webContents.emit('did-finish-load');
    assert.equal(tab.title, 'about:blank');
  });
});

describe('incognito tab events', () => {
  it('an incognito page is never visited, watched for console messages, or joined to a recording', async () => {
    const ctx = mainCtx();
    ctx.observer = { addConsole() {}, traces: { remove() {} } };
    const visited = mock.method(ctx.library, 'visit', () => {});
    const joined = mock.method(ctx.recorder, 'joinIfRecording', () => {});
    const reached = [];
    ctx.recorder.pageReached = (...args) => reached.push(args);
    ctx.tabs = new TabManager(ctx, await incognitoSession());
    const tab = ctx.tabs.find(ctx.tabs.createTab('https://private.test/'));
    await tab.ready;
    const contents = tab.view.webContents;
    contents.emit('did-navigate', {}, 'https://private.test/next');
    contents.emit('did-finish-load');
    await flush();
    assert.equal(visited.mock.callCount(), 0);
    assert.equal(joined.mock.callCount(), 0);
    assert.deepEqual(reached, []);
    assert.equal(contents.listenerCount('console-message'), 0);
  });
});
