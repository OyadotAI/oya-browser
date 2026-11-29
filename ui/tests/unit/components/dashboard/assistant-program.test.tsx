/** Exercise editing, sample runs, and catalog paging through the same dashboard components. */
import { afterEach, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AssistantTester from '@/components/dashboard/assistant-tester';
import Workspace from '@/components/dashboard/assistant-program/workspace';
import { Connections } from '@/components/dashboard/assistant-connections';
import { BrowserProfileField } from '@/components/dashboard/assistant-profile';
import { api } from '@/lib/api-client';
vi.mock('@/lib/api-client', async (actual) => ({
  ...(await actual<typeof import('@/lib/api-client')>()),
  api: vi.fn(),
}));
const mock = vi.mocked(api);
const eventCatalog = [
  {
    name: 'message.received',
    label: 'Message received',
    group: 'Conversation and turns',
    when: 'Before answering.',
    sample: { text: 'Hello' },
    code: 'return { context: input.text };',
    help: 'Return context or a reply.',
  },
];
afterEach(() => {
  cleanup();
  mock.mockReset();
});
it('preserves an event draft across tabs, previews the welcome workflow and saves one revision', async () => {
  const empty = { tools: [], events: {} };
  mock.mockImplementation(async (path, options) => {
    if (options?.method === 'PUT') return { program: (options.body as { program: unknown }).program, revision: 1 };
    if (path.endsWith('/test'))
      return { ok: true, output: 'Hi Sam!', trace: [{ name: 'greet_contact', status: 'completed' }] };
    return { revision: 0, program: empty, eventCatalog };
  });
  const props = { apiKey: 'fixture', id: 'a', readOnly: false };
  const user = userEvent.setup();
  const view = render(<Workspace {...props} tab="Events" />);
  await user.click(await screen.findByRole('button', { name: 'Add function' }));
  view.rerender(<Workspace {...props} tab="Tools" />);
  await user.click(screen.getByRole('button', { name: 'Use welcome example' }));
  await user.click(screen.getByRole('button', { name: 'Run test' }));
  expect(await screen.findByText('Test completed')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByText('Changes saved.')).toBeTruthy();
  expect(mock).toHaveBeenCalledWith(
    '/assistants/a/program',
    expect.objectContaining({
      method: 'PUT',
      body: expect.objectContaining({
        revision: 0,
        program: expect.objectContaining({ events: { 'message.received': 'return { context: input.text };' } }),
      }),
    }),
  );
});
it('keeps a saved Calendar through catalog pagination, failure and retry', async () => {
  const page = { apps: [{ name: 'Example mail', slug: 'mail', action: 'Read mail' }], nextCursor: 'next' };
  mock
    .mockResolvedValueOnce(page)
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce({ apps: [{ name: 'Example files', slug: 'files', action: 'Read file' }], nextCursor: null });
  const user = userEvent.setup();
  render(
    <form aria-label="Editor">
      <Connections apiKey="fixture" configured={false} selected={['googlecalendar']} />
    </form>,
  );
  expect(await screen.findByText('Example mail')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Load more' }));
  await user.click(await screen.findByRole('button', { name: 'Retry loading apps' }));
  expect(await screen.findByText('Example files')).toBeTruthy();
  expect(screen.getByText('Example mail')).toBeTruthy();
  expect(new FormData(screen.getByRole('form') as HTMLFormElement).getAll('connections')).toEqual(['googlecalendar']);
});
it('keeps a missing profile invalid until explicitly replaced', async () => {
  const user = userEvent.setup();
  render(
    <BrowserProfileField
      profiles={[{ id: 'uk', name: 'UK', platform: 'Win32', locale: 'en-GB', timezone: 'Europe/London' }]}
      saved="removed"
    />,
  );
  const select = screen.getByRole('combobox') as HTMLSelectElement;
  expect(select.checkValidity()).toBe(false);
  await user.selectOptions(select, 'uk');
  expect(select.checkValidity()).toBe(true);
  expect(screen.getByText(/Win32 · en-GB · Europe\/London/)).toBeTruthy();
});

it('restores unsaved JavaScript when the same project returns to an assistant', async () => {
  const { DraftCache } = await import('@/components/dashboard/assistant-program/cache');
  mock.mockResolvedValue({ eventCatalog, revision: 0, program: { events: {}, tools: [] } });
  const user = userEvent.setup();
  const editor = (id: string) => (
    <DraftCache scope="fixture">
      <Workspace key={id} apiKey="fixture" id={id} readOnly={false} tab="Events" />
    </DraftCache>
  );
  const view = render(editor('one'));
  await user.click(await screen.findByRole('button', { name: 'Add function' }));
  await user.clear(screen.getByLabelText('JavaScript function body'));
  await user.type(screen.getByLabelText('JavaScript function body'), 'return input;');
  view.rerender(editor('two'));
  expect(await screen.findByRole('button', { name: 'Add function' })).toBeTruthy();
  view.rerender(editor('one'));
  expect(((await screen.findByLabelText('JavaScript function body')) as HTMLTextAreaElement).value).toBe(
    'return input;',
  );
});

it('shows app logos and preserves keyboard selection when a search hides Calendar', async () => {
  const calendar = { name: 'Google Calendar', slug: 'googlecalendar', action: 'Read next event' };
  mock.mockImplementation(async (path) => ({ apps: path.includes('search=mail') ? [] : [calendar], nextCursor: null }));
  const user = userEvent.setup();
  render(
    <form aria-label="Editor">
      <Connections apiKey="fixture" configured selected={[]} />
    </form>,
  );
  const checkbox = await screen.findByRole('checkbox', { name: 'Google Calendar' });
  const logo = screen.getByRole('listitem').querySelector('img')!;
  expect(logo.getAttribute('src')).toEqual('https://logos.composio.dev/api/googlecalendar');
  fireEvent.error(logo);
  expect(screen.getByRole('listitem').querySelector('svg')).toBeTruthy();
  checkbox.focus();
  await user.keyboard('[Space]');
  await user.type(screen.getByRole('searchbox'), 'mail');
  expect(await screen.findByText('No matching connections.')).toBeTruthy();
  expect(new FormData(screen.getByRole('form') as HTMLFormElement).getAll('connections')).toEqual(['googlecalendar']);
});

it('moves a workflow step by keyboard and labels the previous result with its producer', async () => {
  mock.mockResolvedValue({ revision: 0, program: { events: {}, tools: [] }, eventCatalog });
  const user = userEvent.setup();
  render(<Workspace apiKey="fixture" id="workflow" readOnly={false} tab="Tools" />);
  await user.click(await screen.findByRole('button', { name: 'Use welcome example' }));
  expect(screen.getByRole('option', { name: 'Result of step 1 · greet_contact' })).toBeTruthy();
  screen.getByRole('button', { name: 'Move step 2 up' }).focus();
  await user.keyboard('[Space]');
  expect((screen.getByLabelText('Function for step 1') as HTMLSelectElement).value).toBe('offer_help');
  expect((screen.getByLabelText('Input source for step 1') as HTMLSelectElement).value).toBe('input');
});

it('allows retrying the final trace poll after the assistant has already replied', async () => {
  vi.useFakeTimers();
  try {
    const turn = { id: 'm', state: 'completed', reply: 'Hello', tracePending: true };
    mock
      .mockResolvedValueOnce(turn)
      .mockRejectedValueOnce(Error('Polling interrupted'))
      .mockResolvedValueOnce({
        ...turn,
        tracePending: false,
        trace: [{ name: 'turn.completed', status: 'handler failed' }],
      });
    render(<AssistantTester apiKey="fixture" id="a" focus={false} />);
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Test' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send test message' }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retry status check' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(screen.getByText(/turn.completed · handler failed/)).toBeTruthy();
    expect(screen.getByText('Hello')).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('updates untouched samples and recovers the screenshot input using the current example', async () => {
  const fn = { kind: 'function', name: 'print_home', inputs: [], description: 'Explain home', code: 'return input;' };
  const tools = [fn, { ...fn, name: 'other' }];
  mock.mockImplementation(async (path, options) =>
    path.endsWith('/test')
      ? { ok: true, trace: [], output: (options?.body as { input: object }).input }
      : { revision: 0, program: { events: {}, tools }, eventCatalog },
  );
  const user = userEvent.setup();
  render(<Workspace apiKey="fixture" id="sample" readOnly={false} tab="Tools" />);
  const field = (await screen.findByLabelText('Sample input (JSON)')) as HTMLTextAreaElement;
  const names = screen.getByLabelText('Input names (comma-separated)');
  fireEvent.change(names, { target: { value: 'home,address' } });
  const example = { home: 'Flat 2', address: '10 High Street' };
  expect(JSON.parse(field.value)).toEqual(example);
  fireEvent.change(field, { target: { value: '{print_home}' } });
  await user.click(screen.getByRole('button', { name: 'Run test' }));
  expect(field).toBe(document.activeElement);
  expect(screen.getByRole('alert').textContent).toContain('double quotes');
  expect(mock.mock.calls.filter(([path]) => path.endsWith('/test'))).toHaveLength(0);
  const selector = screen.getByRole('combobox', { name: 'Tool' });
  await user.selectOptions(selector, '1');
  await user.selectOptions(selector, '0');
  expect((screen.getByLabelText('Sample input (JSON)') as HTMLTextAreaElement).value).toBe('{print_home}');
  await user.click(screen.getByRole('button', { name: 'Use example' }));
  await user.click(screen.getByRole('button', { name: 'Run test' }));
  expect(screen.getByText('Output').nextElementSibling?.textContent).toBe(JSON.stringify(example, null, 2));
});

it('keeps explicit step references attached through moves and flags a removed producer', async () => {
  const fn = { kind: 'function', name: 'greet', inputs: ['name'], description: 'Greet', code: 'return input;' };
  const home = { ...fn, name: 'print_home', inputs: ['home', 'address'] };
  const steps = [
    { tool: 'greet', from: 'input' },
    { tool: 'print_home', from: 'input' },
    { tool: 'greet', from: 1 },
  ];
  mock.mockResolvedValue({
    revision: 0,
    program: {
      events: {},
      tools: [{ kind: 'workflow', name: 'welcome', inputs: [], description: 'Welcome', steps }, fn, home],
    },
    eventCatalog,
  });
  const user = userEvent.setup();
  render(<Workspace apiKey="fixture" id="sources" readOnly={false} tab="Tools" />);
  const input = (await screen.findByLabelText('Sample input (JSON)')) as HTMLTextAreaElement;
  expect(Object.keys(JSON.parse(input.value))).toEqual(['name', 'home', 'address']);
  await user.click(screen.getByRole('button', { name: 'Move step 1 down' }));
  expect((screen.getByLabelText('Input source for step 3') as HTMLSelectElement).value).toBe('2');
  await user.click(screen.getByRole('button', { name: 'Remove step 2' }));
  expect(screen.getByLabelText('Input source for step 2').getAttribute('aria-invalid')).toBe('true');
  expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(true);
  await user.selectOptions(screen.getByLabelText('Input source for step 2'), 'input');
  expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(false);
});

it('preserves each saved app independently when toggling another connection', async () => {
  const apps = [
    { name: 'Google Calendar', slug: 'googlecalendar', action: 'Read next event', configured: false },
    { name: 'Hacker News', slug: 'hackernews', action: 'Read latest stories', configured: true },
  ];
  mock.mockResolvedValue({ apps, nextCursor: null });
  render(
    <form aria-label="Connections">
      <Connections apiKey="fixture" selected={['googlecalendar']} configured={false} />
    </form>,
  );
  const selected = () => new FormData(screen.getByRole('form') as HTMLFormElement).getAll('connections');
  await userEvent.click(await screen.findByRole('checkbox', { name: 'Hacker News' }));
  expect(selected()).toEqual(['googlecalendar', 'hackernews']);
  await userEvent.click(screen.getByRole('checkbox', { name: 'Google Calendar' }));
  expect(selected()).toEqual(['hackernews']);
});

it('clicks the whole Jira row before OAuth setup and saves its selection across searches', async () => {
  const jira = {
    name: 'Jira',
    slug: 'jira',
    action: 'Read an issue by key',
    configured: false,
    command: '/jira OPS-42',
  };
  mock.mockImplementation(async (path) => ({ apps: path.includes('search=xyz') ? [] : [jira], nextCursor: null }));
  render(
    <form aria-label="Editor">
      <Connections apiKey="fixture" configured={false} selected={[]} />
    </form>,
  );
  const checkbox = await screen.findByRole('checkbox', { name: 'Jira' });
  await userEvent.click(screen.getByText('Jira'));
  expect((checkbox as HTMLInputElement).checked).toBe(true);
  await userEvent.click(screen.getByText('How to finish setup'));
  expect(screen.getByText('COMPOSIO_JIRA_AUTH_CONFIG_ID')).toBeTruthy();
  await userEvent.type(screen.getByRole('searchbox'), 'xyz');
  await screen.findByText('No matching connections.');
  expect(new FormData(screen.getByRole('form') as HTMLFormElement).getAll('connections')).toEqual(['jira']);
});
