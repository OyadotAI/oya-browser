/**
 * Unit tests for the IPC handlers: the human-control guard on page actions,
 * settings, preferences, exports, chat, and the workspace commands.
 */
import { describe, it, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelSettings } from '../../../../src/main/connection/model-settings.ts';
import { shellHandlers } from '../../../../src/main/ipc/index.ts';
import { mainCtx } from '../../support/main-ctx.cjs';
import { incognitoSession } from '../../support/incognito.ts';

describe('IPC handlers', () => {
  let ctx: any, call: any;
  beforeEach(() => {
    ctx = mainCtx({ modelSettings: ModelSettings });
    const handlers: any = shellHandlers(ctx);
    call = (channel, ...args) => handlers[channel]({ sender: ctx.shell.window.webContents }, ...args);
  });

  it('reports browsing mode in the status, so a late renderer leaves the setup screen', async () => {
    ctx.tabs = { getActiveView: () => null };
    ctx.shell.browsingMode = true;
    assert.equal((await call('get-status')).browsing, true);
    ctx.shell.browsingMode = false;
    assert.equal((await call('get-status')).browsing, false);
  });

  it('download-action opens or reveals a download by id, says a missing file is gone, and refuses anything else', async () => {
    const done: string[] = [];
    ctx.downloads = {
      open: (id) => (done.push(`open:${id}`), id === 'here'),
      reveal: (id) => (done.push(`reveal:${id}`), id === 'here'),
      forget: (id) => done.push(`forget:${id}`),
    };
    await call('download-action', 'here', 'open');
    await call('download-action', 'here', 'reveal');
    assert.deepEqual(done, ['open:here', 'reveal:here']);
    await assert.rejects(async () => call('download-action', 'gone', 'open'), /moved or deleted/);
    await assert.rejects(async () => call('download-action', 'here', 'remove'), /Unknown download action/);
    await assert.rejects(async () => call('download-action', 'here', 'constructor'), /Unknown download action/);
    assert.ok(!done.some((d) => d.startsWith('forget')), 'the chip never takes a download off the list');
  });

  it('go-to-share-call asks the indicator and ignores renderer arguments', async () => {
    const asked = [];
    ctx.shareIndicator = { goToCall: (...args) => asked.push(args) };
    await call('go-to-share-call', 99, { tabId: 3 });
    assert.deepEqual(asked, [[]]);
  });

  it('opens only the console of a ws or wss server, never another scheme', async () => {
    assert.equal(
      await call('open-console', 'wss://oyabrowser.com/ws'),
      'https://oyabrowser.com/dashboard?connect=desktop',
    );
    assert.equal(await call('open-console', 'file:///etc/passwd'), null);
    assert.deepEqual(ctx.electron.shell.opened, ['https://oyabrowser.com/dashboard?connect=desktop']);
  });

  it('logs out by forgetting the key and returning to the welcome screen, keeping the server and name', async () => {
    let left = false;
    ctx.tabs = { leaveBrowsingMode: () => (left = true) };
    ctx.config.values = { serverUrl: 'wss://s/ws', apiKey: 'k', browserName: 'Desk' };
    ctx.socket.browserId = 'b1';
    await call('sign-out');
    assert.deepEqual(ctx.config.values, {
      serverUrl: 'wss://s/ws',
      apiKey: '',
      browserName: 'Desk',
      signedOut: true,
      keyFromApp: false,
      account: null,
    });
    assert.equal(ctx.socket.browserId, null);
    assert.ok(left);
  });

  it('logging out closes every incognito window before the normal windows leave browsing', async () => {
    const order: string[] = [];
    ctx.windows = {
      closeIncognito: () => order.push('incognito'),
      each: (run) => run({ tabs: { leaveBrowsingMode: () => order.push('leave') } }),
    };
    await call('sign-out');
    assert.deepEqual(order, ['incognito', 'leave']);
  });

  it('logging out aborts in-flight chat runs and clears chatAbort', async () => {
    const tabRun = new AbortController();
    const fallback = new AbortController();
    ctx.tabs = { leaveBrowsingMode: () => {} };
    ctx.chatRuns = new Map([[1, tabRun]]);
    ctx.chatAbort = fallback;
    await call('sign-out');
    assert.equal(tabRun.signal.aborted, true);
    assert.equal(fallback.signal.aborted, true);
    assert.equal(ctx.chatRuns.size, 0);
    assert.equal(ctx.chatAbort, null);
  });

  it('a new tab or a step back in an incognito window never becomes a recording step', async () => {
    const recorded: string[] = [];
    ctx.recorder.recordNavigation = (url) => recorded.push(url);
    ctx.recorder.recordHistory = async (action) => void recorded.push(action);
    const page = { session: await incognitoSession(), navigationHistory: { canGoBack: () => true }, goBack() {} };
    ctx.tabs = {
      privateSession: page.session,
      createTab: () => 1,
      activeTabId: 1,
      getActiveView: () => ({ webContents: page }),
    };
    const handlers: any = shellHandlers(ctx);
    await handlers['new-tab']({}, 'https://private.test/');
    await handlers['go-back']({});
    assert.deepEqual(recorded, []);
  });

  it('opens an incognito window when the shell asks', async () => {
    let opened = 0;
    ctx.windows = { newIncognitoWindow: async () => void opened++ };
    await call('new-incognito-window');
    assert.equal(opened, 1);
  });

  it('asks the server who this browser is signed in as, with its key, and remembers the answer', async () => {
    ctx.config.values = { serverUrl: 'wss://s.test/ws', apiKey: 'k' };
    const account = { email: 'ada@example.com', name: 'Ada', plan: 'pro', project: { id: 'prj_1', name: 'Lab' } };
    const fetch = mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => account }));
    assert.deepEqual(await call('get-account'), account);
    const [url, init] = fetch.mock.calls[0].arguments;
    assert.deepEqual([url, init.headers.Authorization], ['https://s.test/api/auth/whoami', 'Bearer k']);
    assert.deepEqual(ctx.config.values.account, account);
    fetch.mock.restore();
  });

  it('answers the account it last knew while offline, or when the server cannot say', async () => {
    const known = { email: 'ada@example.com', project: { id: 'prj_1', name: 'Lab' } };
    ctx.config.values = { serverUrl: 'wss://s.test/ws', apiKey: 'k', account: known };
    const fetch = mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 404 }));
    assert.deepEqual(await call('get-account'), known, 'a server without whoami');
    ctx.socket.ready = false;
    assert.deepEqual(await call('get-account'), known, 'offline');
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  });

  it('drops an answer that arrives after the browser moved to another key', async () => {
    ctx.config.values = { serverUrl: 'wss://s.test/ws', apiKey: 'k', account: null };
    const late = { email: 'ada@example.com', project: { id: 'prj_1', name: 'Lab' } };
    const fetch = mock.method(globalThis, 'fetch', async () => {
      ctx.config.values.apiKey = 'k2';
      return { ok: true, json: async () => late };
    });
    assert.equal(await call('get-account'), null);
    assert.equal(ctx.config.values.account, null, "the previous key's account is not saved under the new one");
    fetch.mock.restore();
  });

  it('forgets the account when the browser moves to another key or server', async () => {
    ctx.config.values = { serverUrl: 'wss://s/ws', apiKey: 'k', account: { email: 'ada@example.com' } };
    await call('save-config', { browserName: 'Desk' });
    assert.equal(ctx.config.values.account.email, 'ada@example.com', 'a new name is the same account');
    await call('save-config', { apiKey: 'k2' });
    assert.equal(ctx.config.values.account, null);
  });

  it('reports when the logins last went to the server', async () => {
    ctx.tabs = { getActiveView: () => null };
    ctx.cookies = { syncedAt: () => 1234 };
    assert.equal((await call('get-status')).syncedAt, 1234);
  });

  it('signing in again clears the logged-out mark', async () => {
    ctx.config.values = { signedOut: true };
    await call('save-config', { serverUrl: 'wss://s/ws', apiKey: 'k2' });
    assert.equal(ctx.config.values.signedOut, false);
  });

  it('refuses page actions while an agent has control', async () => {
    ctx.control.state = { interactive: false, mode: 'agent', mine: false };
    ctx.shield.requireHumanControl = () => {
      throw new Error('Switch to Human Mode');
    };
    for (const channel of [
      'navigate',
      'go-back',
      'go-forward',
      'new-tab',
      'close-tab',
      'move-tab',
      'tab-menu',
      'start-recording',
    ]) {
      await assert.rejects(async () => call(channel, 'x'), /Switch to Human Mode/, channel);
    }
  });

  it("hands find's typing, steps and close to the window's find bar, which checks them", async () => {
    const search = mock.method(ctx.findBar, 'search');
    const step = mock.method(ctx.findBar, 'step');
    const dismiss = mock.method(ctx.findBar, 'dismiss');
    await call('find-in-page', 'cat');
    await call('find-step', true);
    await call('find-step', 'yes');
    await call('close-find');
    assert.deepEqual(search.mock.calls[0].arguments, ['cat']);
    assert.deepEqual(
      step.mock.calls.map((c) => c.arguments),
      [[true], [false]],
    );
    assert.equal(dismiss.mock.callCount(), 1);
  });

  it('reset-zoom resets the shown page through the guarded helper', async () => {
    const page = { webContents: { level: 1, isDestroyed: () => false } } as any;
    page.webContents.getZoomLevel = () => page.webContents.level;
    page.webContents.setZoomLevel = (level) => (page.webContents.level = level);
    ctx.tabs = { activeTabId: 4, getActiveView: () => page, find: () => ({ id: 4, view: page }) };
    ctx.agentTab.humanMay = () => false;
    await call('reset-zoom');
    assert.equal(page.webContents.level, 1, 'refused while an agent holds the tab');
    ctx.agentTab.humanMay = () => true;
    await call('reset-zoom');
    assert.equal(page.webContents.level, 0);
  });

  it('enters browsing mode on the first navigation', async () => {
    let entered;
    ctx.shell.browsingMode = false;
    ctx.tabs = { getActiveView: () => null, enterBrowsingMode: (url) => (entered = url) };
    assert.equal(await call('navigate', 'a.test'), undefined);
    assert.equal(entered, 'a.test');
  });

  it('records Back and Forward before going, and records nothing when there is nowhere to go', async () => {
    const order = [];
    const history = { canGoBack: () => true, canGoForward: () => false };
    const contents = {
      navigationHistory: history,
      goBack: () => order.push('back'),
      goForward: () => order.push('fwd'),
    };
    ctx.tabs = { getActiveView: () => ({ webContents: contents }) };
    ctx.recorder.recordHistory = async (action) => order.push(action);
    await call('go-back');
    await call('go-forward');
    assert.deepEqual(order, ['go_back', 'back']);
  });

  it('opens a new tab on the start page, recording nothing, and records a tab opened on an address', () => {
    const recorded = [];
    ctx.tabs = { createTab: () => 5 };
    ctx.recorder.recordNavigation = (url) => recorded.push(url);
    assert.equal(call('new-tab'), 5);
    assert.deepEqual(recorded, []);
    call('new-tab', 'https://a.test/');
    assert.deepEqual(recorded, ['https://a.test/']);
  });

  it('saves settings and reconnects with them', () => {
    assert.equal(call('save-config', { apiKey: 'k2' }), true);
    assert.equal(ctx.config.values.apiKey, 'k2');
    assert.deepEqual([ctx.config.saves, ctx.socket.disconnects, ctx.socket.connects], [1, 1, 1]);
  });

  it('refuses a plaintext ws:// server that is not this machine', () => {
    assert.throws(() => call('save-config', { serverUrl: 'ws://evil.example/ws', apiKey: 'k2' }), /wss:\/\//);
    assert.equal(ctx.config.saves, 0);
  });

  it('accepts ws:// to this machine', () => {
    assert.equal(call('save-config', { serverUrl: 'ws://localhost:3000/ws' }), true);
  });

  it('keeps a key entered in the app over OYA_API_KEY on later launches', () => {
    call('save-config', { apiKey: 'k2' });
    assert.equal(ctx.config.values.keyFromApp, true);
    call('save-config', { persona: 'p-work' });
    assert.equal(ctx.config.values.keyFromApp, true, 'choosing a profile keeps it');
  });

  it("starts a fresh session and the default persona on another project's key or server", () => {
    ctx.config.values = { serverUrl: 'wss://s/ws', apiKey: 'k1', persona: 'm-old-project' };
    ctx.socket.browserId = 'b-old';
    call('save-config', { serverUrl: 'wss://s/ws', apiKey: 'k2' });
    assert.deepEqual([ctx.socket.browserId, ctx.config.values.persona], [null, 'default']);
  });

  it('keeps the session and persona when the key and server stay the same', () => {
    ctx.config.values = { serverUrl: 'wss://s/ws', apiKey: 'k1', persona: 'p-work' };
    ctx.socket.browserId = 'b1';
    call('save-config', { serverUrl: 'wss://s/ws', apiKey: 'k1', browserName: 'Desk' });
    assert.deepEqual([ctx.socket.browserId, ctx.config.values.persona], ['b1', 'p-work']);
  });

  it('answers a failed control change with the state as it stands', async () => {
    ctx.control.change = async () => {
      throw new Error('Another operator has control');
    };
    const answer = await call('change-control', 'acquire');
    assert.equal(answer.error, 'Another operator has control');
    assert.equal(answer.state.mode, 'human');
  });

  it('includes per-tab permissions in initial and changed control states while agents work', async () => {
    ctx.control.state = { interactive: false, mode: 'agent', mine: true };
    ctx.tabs.activeTabId = 7;
    ctx.agentTab.humanMay = (id) => id !== 7;
    ctx.control.change = async () => ctx.control.state;
    const initial = call('get-control-state');
    const changed = (await call('change-control', 'release')).state;
    for (const state of [initial, changed]) {
      assert.equal(state.pageInteractive, false);
      assert.equal(state.newTabInteractive, true);
    }
    ctx.agentTab.humanMay = () => true;
    assert.equal(call('get-control-state').pageInteractive, true);
  });

  it('keeps per-tab permissions when a control change fails', async () => {
    ctx.tabs.activeTabId = 7;
    ctx.agentTab.humanMay = (id) => id === null;
    ctx.control.change = async () => {
      throw new Error('Control unavailable');
    };
    const answer = await call('change-control', 'acquire');
    assert.equal(answer.error, 'Control unavailable');
    assert.equal(answer.state.pageInteractive, false);
    assert.equal(answer.state.newTabInteractive, true);
  });

  it('keeps only known themes, and no pane: launch always opens on Ask', () => {
    assert.equal(call('save-ui-preferences', null), false);
    call('save-ui-preferences', { theme: 'dark', pane: 'record', pageFormat: 'xml' });
    assert.deepEqual(ctx.config.values.ui, { theme: 'dark' });
  });

  it('repaints the window in the theme the person chose, so its caption buttons follow it', () => {
    call('save-ui-preferences', { theme: 'dark' });
    assert.equal(ctx.shell.repaints, 1);
  });

  it('saves the default page format chosen in settings, TOON until one is', () => {
    assert.equal(call('get-ui-preferences').pageFormat, 'toon');
    assert.deepEqual(call('get-ui-preferences').pageFormats, ['markdown', 'toon', 'jsonl']);
    call('save-ui-preferences', { pageFormat: 'jsonl' });
    assert.equal(call('get-ui-preferences').pageFormat, 'jsonl');
  });

  it('renders a kept analysis again in the format asked for, and nothing for an unknown one', () => {
    const analysis = { facts: { url: 'https://a.test/' }, blocks: [{ region: 'main', kind: 'h1', text: 'Hi' }] };
    assert.equal(
      call('render-page', analysis, 'jsonl'),
      '{"page":{"url":"https://a.test/"}}\n{"region":"main","kind":"h1","text":"Hi"}',
    );
    assert.equal(call('render-page', analysis, 'xml'), '');
    assert.equal(call('render-page', { markdown: '# old' }, 'toon'), '');
  });

  it('refuses to save a profile while offline', async () => {
    ctx.socket.ready = false;
    await assert.rejects(call('save-profile'), /Connect the desktop/);
  });

  it('flushes cookies and storage when saving a profile', async () => {
    const steps = [];
    ctx.cookies = { flushCookieChanges: () => steps.push('flush'), dumpCookies: async () => steps.push('dump') };
    ctx.persona.session = () => ({
      cookies: { flushStore: async () => steps.push('store') },
      flushStorageData: () => steps.push('storage'),
    });
    await call('save-profile');
    assert.deepEqual(steps, ['flush', 'dump', 'store', 'storage']);
    assert.deepEqual(ctx.socket.sent.at(-1), { type: 'profile_flush' });
  });

  it('exports Playwright code owner-only, under a safe name', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oya-export-')), 'x.mjs');
    ctx.electron.dialog.answers.saveDialog.push({ canceled: false, filePath: file });
    assert.deepEqual(await call('export-playwright', { code: 'test()', name: '../evil' }), { saved: true });
    assert.equal(ctx.electron.dialog.asked[0][1].defaultPath, 'playbook.mjs');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    await assert.rejects(call('export-playwright', { code: 1 }), /Invalid Playwright export/);
    assert.deepEqual(await call('export-playwright', { code: '' }), { canceled: true });
  });

  it("saves the agent's last run as a playbook by name alone", async () => {
    ctx.config.values = { serverUrl: 'ws://s.test/ws', apiKey: 'k' };
    const answer = { name: 'lookup', steps: 3 };
    const fetch = mock.method(globalThis, 'fetch', async () => ({
      status: 200,
      text: async () => JSON.stringify(answer),
    }));
    assert.deepEqual(await call('save-chat-playbook', 'lookup'), answer);
    const [url, init] = fetch.mock.calls[0].arguments;
    assert.equal(url, 'http://s.test/api/browsers/b1/playbooks');
    assert.deepEqual(JSON.parse(init.body), { name: 'lookup' });
    fetch.mock.restore();
  });

  it('refuses to save a playbook while disconnected', async () => {
    ctx.socket.ready = false;
    assert.deepEqual(await call('save-chat-playbook', 'lookup'), { error: 'Not connected to server' });
  });

  it('relays chat to the server and explains a non-JSON answer', async () => {
    ctx.config.values = { serverUrl: 'ws://s.test/ws', apiKey: 'k' };
    const fetch = mock.method(globalThis, 'fetch', async () => ({ status: 200, text: async () => '{"reply":"hi"}' }));
    assert.deepEqual(await call('send-chat', [{ role: 'user' }]), { reply: 'hi' });
    assert.equal(fetch.mock.calls[0].arguments[0], 'http://s.test/api/browsers/b1/chat');
    fetch.mock.mockImplementation(async () => ({ status: 502, text: async () => '<html>' }));
    assert.deepEqual(await call('send-chat', []), { error: 'Server returned 502: <html>' });
    assert.equal(ctx.shield.ended, 2, 'each run, answered or failed, tells the shield it ended');
    ctx.socket.ready = false;
    assert.deepEqual(await call('send-chat', []), { error: 'Not connected to server' });
    fetch.mock.restore();
  });

  it('explains a chat cut mid-run whose run the server no longer has, instead of saying "terminated"', async () => {
    ctx.config.values = { serverUrl: 'ws://s.test/ws', apiKey: 'k' };
    const fetch = mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.endsWith('/chat')) throw new TypeError('terminated');
      return new Response(JSON.stringify({ error: 'No chat run to resume' }), { status: 404 });
    });
    assert.match((await call('send-chat', [{ role: 'user' }])).error, /dropped and the run could not be resumed/);
    fetch.mock.restore();
  });

  /** A server config: the key runs on OpenAI's gpt-4.1 with its own key, and offers two providers. */
  const SERVER = {
    llm_provider: 'openai',
    effective: { hasLlmKey: true, model: 'gpt-4.1', baseUrl: 'https://api.openai.com/v1' },
    llm_catalog: [
      { id: 'openai', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini', models: [] },
      { id: 'openrouter', base: 'https://openrouter.ai/api/v1', model: 'a/b', models: [] },
    ],
  };

  /** Fakes the server: GET /config answers `config`, POST /config answers ok. Returns the fetch mock. */
  const fakeServer = (config = SERVER) => {
    ctx.config.values = { serverUrl: 'ws://s.test/ws', apiKey: 'k' };
    return mock.method(globalThis, 'fetch', async (_url, init) => ({
      ok: true,
      json: async () => (init?.method === 'POST' ? { ok: true } : config),
    }));
  };

  /** The body of the POST /config a save sent. */
  const posted = (fetch) =>
    JSON.parse(fetch.mock.calls.find((c) => c.arguments[1]?.method === 'POST').arguments[1].body);

  it('keeps the model chosen in Ask, and needs no key while the provider stays the same', async () => {
    const fetch = fakeServer();
    assert.deepEqual(await call('save-model-key', { provider: 'openai', model: 'gpt-6-sol', key: '' }), { ok: true });
    assert.deepEqual(posted(fetch), { llm_provider: 'openai', chat_model: 'gpt-6-sol' });
    fetch.mock.restore();
  });

  it('asks for a key when the provider changes, and then resets the endpoint to the new provider', async () => {
    const fetch = fakeServer();
    assert.match((await call('save-model-key', { provider: 'openrouter', model: 'a/b', key: '' })).error, /API key/);
    assert.deepEqual(await call('save-model-key', { provider: 'openrouter', model: 'a/b', key: ' sk-or-1 ' }), {
      ok: true,
    });
    assert.deepEqual(posted(fetch), {
      llm_provider: 'openrouter',
      chat_model: 'a/b',
      openai_api_key: 'sk-or-1',
      openai_base_url: null,
    });
    fetch.mock.restore();
  });

  it('refuses a provider the server does not offer, and quotes the server when it refuses', async () => {
    const fetch = fakeServer();
    assert.match((await call('save-model-key', { provider: 'evil', model: 'x', key: 'k' })).error, /Pick a provider/);
    fetch.mock.mockImplementation(async (_url, init) =>
      init?.method === 'POST'
        ? { ok: false, status: 403, json: async () => ({ error: 'No' }) }
        : { ok: true, json: async () => SERVER },
    );
    assert.deepEqual(await call('save-model-key', { provider: 'openai', model: 'm', key: 'sk-1' }), { error: 'No' });
    fetch.mock.restore();
  });

  it('tells Ask the provider, model and catalog the server runs on, and reports unavailable settings explicitly', async () => {
    const fetch = fakeServer();
    assert.deepEqual(await call('model-status'), {
      signedIn: true,
      hasLlmKey: true,
      provider: 'openai',
      model: 'gpt-4.1',
      catalog: SERVER.llm_catalog,
      baseUrl: SERVER.effective.baseUrl,
    });
    fetch.mock.mockImplementation(async () => ({ ok: false, status: 500 }));
    assert.deepEqual(await call('model-status'), {
      signedIn: true,
      error: 'Could not load model settings. Try again.',
    });
    ctx.config.values = { serverUrl: 'ws://s.test/ws', apiKey: '' };
    ctx.socket.ready = false;
    assert.deepEqual(await call('model-status'), { signedIn: false, error: 'Reconnect to load model settings.' });
    fetch.mock.restore();
  });

  it('names the provider from the endpoint when the key saved none, and offers the old providers to an older server', async () => {
    const fetch = fakeServer({
      effective: { hasLlmKey: true, model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
    });
    const status = await call('model-status');
    assert.deepEqual(
      status.catalog.map((p) => p.id),
      ['anthropic', 'openai', 'gemini'],
    );
    assert.deepEqual(await call('model-status', true), {
      signedIn: true,
      error: 'This server needs an update to support model setup.',
    });
    fetch.mock.restore();
    const fromHost = fakeServer({ ...SERVER, llm_provider: '' });
    assert.equal((await call('model-status')).provider, 'openai');
    fromHost.mock.restore();
  });

  it('sends attached files to the server as the chat data', async () => {
    ctx.config.values = { serverUrl: 'ws://s.test/ws', apiKey: 'k' };
    const fetch = mock.method(globalThis, 'fetch', async () => ({ status: 200, text: async () => '{}' }));
    const data = { file1: { file: 'a.pdf', type: 'application/pdf', b64: 'YQ==' } };
    await call('send-chat', [{ role: 'user', content: 'upload it' }], data);
    assert.deepEqual(JSON.parse(fetch.mock.calls[0].arguments[1].body).data, data);
    fetch.mock.restore();
  });

  it('stops the chat in flight by hanging up, and answers it as stopped', async () => {
    ctx.config.values = { serverUrl: 'ws://s.test/ws', apiKey: 'k' };
    const fetch = mock.method(globalThis, 'fetch', (_url, init) => {
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    });
    const asking = call('send-chat', [{ role: 'user' }]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await call('stop-chat'), true);
    assert.deepEqual(await asking, { error: 'Stopped' });
    assert.equal(await call('stop-chat'), false, 'nothing left to stop');
    fetch.mock.restore();
  });

  it('refuses a second chat while one is running, so two runs never fight over a page', async () => {
    ctx.config.values = { serverUrl: 'ws://s.test/ws', apiKey: 'k' };
    let answer;
    const fetch = mock.method(globalThis, 'fetch', () => new Promise((resolve) => (answer = resolve)));
    const first = call('send-chat', [{ role: 'user' }]);
    assert.match((await call('send-chat', [{ role: 'user' }])).error, /busy/);
    assert.equal(ctx.shield.ended, undefined, 'a refused chat leaves the running one’s show alone');
    await new Promise((resolve) => setImmediate(resolve));
    answer({ status: 200, text: async () => '{"text":"done"}' });
    assert.deepEqual(await first, { text: 'done' });
    assert.equal(ctx.shield.ended, 1, 'the run that ran tells the shield it ended');
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  });

  it("lists the project's personas for the profile picker, with the one asked for", async () => {
    ctx.config.values = { serverUrl: 'wss://s.test/ws', apiKey: 'k', persona: 'p-2' };
    const personas = [
      { id: 'd', name: 'Default', isDefault: true, fingerprint: {} },
      { id: 'p-2', name: 'Work', isDefault: false },
    ];
    const fetch = mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ personas }) }));
    const answer = await call('list-personas');
    assert.equal(fetch.mock.calls[0].arguments[0], 'https://s.test/api/personas');
    assert.equal(fetch.mock.calls[0].arguments[1].headers.Authorization, 'Bearer k');
    assert.deepEqual(answer, {
      personas: [
        { id: 'd', name: 'Default', isDefault: true },
        { id: 'p-2', name: 'Work', isDefault: false },
      ],
      active: 'p-2',
    });
    fetch.mock.restore();
  });

  it('lists no personas while offline, and says why when the server refuses', async () => {
    ctx.socket.ready = false;
    assert.deepEqual(await call('list-personas'), { personas: [], active: 'default' });
    ctx.socket.ready = true;
    const fetch = mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 401 }));
    await assert.rejects(call('list-personas'), /Server returned 401/);
    fetch.mock.restore();
  });

  it('lends control to the agent for an Ask, and gives it back to the person after', async () => {
    ctx.config.values = { serverUrl: 'ws://s.test/ws', apiKey: 'k' };
    const order = [];
    ctx.control.change = async (action) => order.push(action);
    const fetch = mock.method(globalThis, 'fetch', async () => {
      order.push('ask');
      return { status: 200, text: async () => '{"text":"done"}' };
    });
    assert.deepEqual(await call('send-chat', [{ role: 'user' }]), { text: 'done' });
    assert.deepEqual(order, ['return', 'ask', 'acquire']);
    fetch.mock.restore();
  });

  it('leaves control alone when the agent already has it, and resumes paused automation', async () => {
    ctx.config.values = { serverUrl: 'ws://s.test/ws', apiKey: 'k' };
    const fetch = mock.method(globalThis, 'fetch', async () => ({ status: 200, text: async () => '{}' }));
    ctx.control.state = { mode: 'agent', mine: false };
    await call('send-chat', []);
    assert.deepEqual(ctx.control.changes, []);
    ctx.control.state = { mode: 'paused' };
    await call('send-chat', []);
    assert.deepEqual(ctx.control.changes, ['return']);
    fetch.mock.restore();
  });

  it('does not ask when the browser cannot be handed to the agent', async () => {
    ctx.config.values = { serverUrl: 'ws://s.test/ws', apiKey: 'k' };
    const fetch = mock.method(globalThis, 'fetch', async () => ({ status: 200, text: async () => '{}' }));
    ctx.control.change = async () => {
      throw new Error('Another operator has control');
    };
    assert.deepEqual(await call('send-chat', []), {
      error: 'Could not hand the browser to the agent: Another operator has control',
    });
    assert.equal(fetch.mock.callCount(), 0);
    fetch.mock.restore();
  });

  it('toggles and resizes the dev panel through the layout', () => {
    ctx.layout = { toggle: (reduced) => `toggled ${reduced}`, resize: (w) => w * 2 };
    assert.equal(call('toggle-dev-panel', true), 'toggled true');
    assert.equal(call('resize-dev-panel', 3), 6);
  });
});

describe('workspace channel', () => {
  let ctx: any, call: any;
  beforeEach(() => {
    ctx = mainCtx({ modelSettings: ModelSettings });
    const handlers: any = shellHandlers(ctx);
    call = (...args) => handlers.workspace({}, ...args);
    ctx.channel = (name, ...args) => handlers[name]({}, ...args);
    ctx.workspace = {
      draft: { id: 'd', steps: [{ action: 'click' }], secrets: ['pw'] },
      busy: () => false,
      snapshot: () => 'snapshot',
      edit(command) {
        this.edited = command;
        return 'edited';
      },
      start: async (command) => ['started', command.type],
      control: (command) => ['control', command],
    };
    ctx.recorder = {
      recording: false,
      adopt(steps, secrets) {
        this.adopted = [steps, secrets];
      },
      // A queue that hands work the last task's result, as the old one did.
      queueRecording: (work) => work({ recording: false }),
      startRecording: async (resume) => (ctx.resumed = resume),
    };
  });

  it('waits for the workspace to exist', async () => {
    ctx.workspace = null;
    await assert.rejects(call({ type: 'get' }), /Workspace is starting/);
  });

  it('treats unknown command types as edits, and the recording follows', async () => {
    assert.equal(await call({ type: 'rename', name: 'x' }), 'edited');
    assert.deepEqual(ctx.recorder.adopted, [[{ action: 'click' }], ['pw']]);
    assert.notEqual(ctx.recorder.adopted[0], ctx.workspace.draft.steps, 'the recording gets its own copy');
  });

  it('runs a validation only once the person confirms', async () => {
    assert.equal(await call({ type: 'validate' }), 'snapshot');
    ctx.electron.dialog.answers.messageBox.push({ response: 1 });
    assert.deepEqual(await call({ type: 'validate' }), ['started', 'validate']);
  });

  it('hands control back before resuming a paused run', async () => {
    assert.deepEqual(await call({ type: 'control', command: 'resume' }), ['control', 'resume']);
    assert.deepEqual(ctx.control.changes, ['return']);
    await call({ type: 'control', command: 'stop' });
    assert.deepEqual(ctx.control.changes, ['return']);
  });

  it('starts a recording afresh, never resuming whatever ran before', async () => {
    await ctx.channel('start-recording');
    assert.equal(ctx.resumed, undefined);
  });

  it('resumes a paused recording', async () => {
    assert.equal(await call({ type: 'resume-recording' }), 'snapshot');
    assert.equal(ctx.resumed, true);
  });

  it('refuses to pick a target during recording or without a page', async () => {
    ctx.recorder.recording = true;
    await assert.rejects(call({ type: 'pick' }), /Pause recording/);
    ctx.recorder.recording = false;
    ctx.tabs = { getActiveView: () => null };
    await assert.rejects(call({ type: 'pick' }), /Open a page first/);
  });

  it('saves a diagnostics report owner-only where the person chooses', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oya-support-')), 'd.json');
    ctx.workspace.support = () => ({ ok: 1 });
    ctx.workspace.snapshot = () => ({ draft: {} });
    ctx.electron.dialog.answers.saveDialog.push({ canceled: false, filePath: file });
    assert.deepEqual(await call({ type: 'support' }), { draft: {}, supportSaved: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ok: 1 });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it('says a cancelled diagnostics report was not saved', async () => {
    ctx.workspace.support = () => ({ ok: 1 });
    ctx.workspace.snapshot = () => ({ draft: {} });
    ctx.electron.dialog.answers.saveDialog.push({ canceled: true });
    assert.equal((await call({ type: 'support' })).supportSaved, false);
  });
});
