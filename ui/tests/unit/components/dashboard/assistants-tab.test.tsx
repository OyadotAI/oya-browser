/** Verify first-use, returning and failed-create paths in the project dashboard. */
import { afterEach, expect, it, vi } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { api } from '@/lib/api-client';
import AssistantsTab from '@/components/dashboard/assistants-tab';
const mockApi = vi.hoisted(() => vi.fn<typeof api>());
vi.mock('@/lib/api-client', async (actual) => ({
  ...(await actual<typeof import('@/lib/api-client')>()),
  api: (path: string, options: Parameters<typeof api>[1]) =>
    path.startsWith('/assistants/connections/catalog?')
      ? Promise.resolve({
          apps: [{ name: 'Google Calendar', slug: 'googlecalendar', action: 'Read next event' }],
          nextCursor: null,
        })
      : path.endsWith('/whatsapp/reply-policy')
        ? Promise.resolve({ mode: 'nobody', numbers: [] })
        : mockApi(path, options),
}));
const agent = { id: 'a', name: 'Muse', instructions: 'Be brief' };
afterEach(() => {
  cleanup();
  mockApi.mockReset();
});
it('shows the empty creation form after loading and keeps its draft across a failed save', async () => {
  mockApi
    .mockResolvedValueOnce({ assistants: [] })
    .mockRejectedValueOnce(new Error('Save interrupted'))
    .mockResolvedValueOnce(agent)
    .mockResolvedValueOnce({ state: 'disconnected', qr: null, canPair: true });
  const user = userEvent.setup();
  render(<AssistantsTab apiKey="fixture" />);
  expect(screen.getByRole('status').textContent).toContain('Loading');
  await user.type(await screen.findByLabelText('Name'), 'Muse');
  await user.type(screen.getByLabelText('Instructions'), 'Be brief');
  await user.click(screen.getByRole('button', { name: 'Create assistant' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Save interrupted');
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Muse');
  await user.click(screen.getByRole('button', { name: 'Create assistant' }));
  expect(await screen.findByLabelText('Message')).toBe(document.activeElement);
  expect(screen.getByRole('button', { name: 'Muse' }).getAttribute('aria-current')).toBe('true');
});
it('retries a failed list, opens an existing assistant, and cancels creation back to the previous selection', async () => {
  const second = { ...agent, id: 'b', name: 'Fo' };
  mockApi
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce({ assistants: [agent, second] })
    .mockResolvedValue({ state: 'disconnected', qr: null, canPair: false });
  const user = userEvent.setup();
  render(<AssistantsTab apiKey="fixture" />);
  await user.click(await screen.findByRole('button', { name: 'Retry' }));
  expect((await screen.findByRole('button', { name: 'Muse' })).getAttribute('aria-current')).toBe('true');
  await user.click(screen.getByRole('button', { name: 'Fo' }));
  await user.click(screen.getByRole('button', { name: 'New assistant' }));
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('button', { name: 'Fo' }).getAttribute('aria-current')).toBe('true');
  expect(screen.queryByRole('button', { name: 'Link WhatsApp number' })).toBeNull();
});

it('retains an unsaved draft when a credential refresh fails to reload the list', async () => {
  mockApi
    .mockResolvedValueOnce({ assistants: [] })
    .mockRejectedValueOnce(new Error('Refresh interrupted'))
    .mockResolvedValueOnce({ assistants: [] });
  const user = userEvent.setup();
  const view = render(<AssistantsTab apiKey="first" />);
  await user.type(await screen.findByLabelText('Name'), 'My draft');
  view.rerender(<AssistantsTab apiKey="renewed" />);
  await user.click(await screen.findByRole('button', { name: 'Retry' }));
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('My draft');
});

it('saves a model for the selected assistant without remounting its test composer', async () => {
  const modelChoices = { provider: 'gemini', defaultModel: 'default', models: [{ id: 'fast', label: 'Fast' }] };
  mockApi
    .mockResolvedValueOnce({ assistants: [agent], modelChoices })
    .mockResolvedValueOnce({ state: 'ready', qr: null, canPair: false })
    .mockResolvedValueOnce({ ...agent, model: { provider: 'gemini', model: 'fast' } });
  const user = userEvent.setup();
  render(<AssistantsTab apiKey="fixture" />);
  await user.type(await screen.findByLabelText('Message'), 'Keep this');
  await user.click(screen.getByText('Model settings'));
  await user.selectOptions(screen.getByRole('combobox', { name: 'Model' }), 'fast');
  await user.click(screen.getByRole('button', { name: 'Save model' }));
  expect(await screen.findByText('Saved. The next message will use fast.')).toBeTruthy();
  expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('Keep this');
  expect(mockApi).toHaveBeenCalledWith('/assistants/a/model', {
    key: 'fixture',
    method: 'PATCH',
    body: { model: { provider: 'gemini', model: 'fast' } },
  });
});

it('edits a listed assistant in place and preserves the tester and attached skills', async () => {
  const old = { ...agent, skillIds: ['s'], plugins: ['public-web'], connections: [] };
  const updated = { ...old, name: 'Atlas', plugins: [], connections: ['googlecalendar'] };
  mockApi
    .mockResolvedValueOnce({
      assistants: [old],
      calendarConfigured: true,
      skills: [{ id: 's', name: 'Compare prices', instructions: 'Use totals.' }],
    })
    .mockResolvedValueOnce({ state: 'ready', canPair: false })
    .mockResolvedValueOnce(updated);
  const user = userEvent.setup();
  render(<AssistantsTab apiKey="fixture" />);
  await user.type(await screen.findByLabelText('Message'), 'Keep my draft');
  await user.click(screen.getByRole('button', { name: 'Edit assistant' }));
  await user.clear(screen.getByLabelText('Name'));
  await user.type(screen.getByLabelText('Name'), 'Atlas');
  await user.click(screen.getByLabelText('Public web browsing'));
  await user.click(await screen.findByRole('checkbox', { name: 'Google Calendar' }));
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByRole('heading', { name: 'Atlas' })).toBeTruthy();
  expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('Keep my draft');
  expect(mockApi).toHaveBeenCalledWith('/assistants/a', {
    key: 'fixture',
    method: 'PUT',
    body: {
      name: 'Atlas',
      instructions: 'Be brief',
      model: null,
      skillIds: ['s'],
      plugins: [],
      connections: ['googlecalendar'],
    },
  });
});
it('lets a builder inspect a second provider without sending an assistant or credential update', async () => {
  const modelChoices = {
    provider: 'gemini',
    defaultModel: 'gemini-fast',
    models: [],
    canConfigure: true,
    providers: [
      { id: 'gemini', label: 'Gemini', models: [] },
      { id: 'openai', label: 'OpenAI', models: [{ id: 'gpt', label: 'GPT', reason: 'Requires provider setup' }] },
    ],
  };
  mockApi.mockResolvedValueOnce({ assistants: [], skills: [], modelChoices });
  render(<AssistantsTab apiKey="fixture" />);
  const user = userEvent.setup();
  await user.selectOptions(await screen.findByLabelText('Provider'), 'openai');
  expect((screen.getByRole('option', { name: /GPT.*Requires provider setup/ }) as HTMLOptionElement).disabled).toBe(
    true,
  );
  expect(screen.getByRole('button', { name: 'Set up provider' })).toBeTruthy();
  expect(mockApi.mock.calls).toHaveLength(1);
});

it('creates a reusable skill without submitting the assistant and attaches it on explicit save', async () => {
  const skill = { id: 's', name: 'Bookings', instructions: 'Ask for a date.' };
  mockApi
    .mockResolvedValueOnce({ assistants: [] })
    .mockResolvedValueOnce(skill)
    .mockResolvedValueOnce(agent)
    .mockResolvedValueOnce({ state: 'disconnected', canPair: false });
  const user = userEvent.setup();
  render(<AssistantsTab apiKey="fixture" />);
  await user.type(await screen.findByLabelText('Name'), agent.name);
  await user.type(screen.getByLabelText('Instructions'), agent.instructions);
  await user.click(screen.getByRole('button', { name: 'New skill' }));
  await user.type(screen.getByLabelText('Skill name'), 'Bookings{Enter}');
  expect(mockApi.mock.calls).toHaveLength(1);
  await user.type(screen.getByLabelText('Skill instructions'), skill.instructions);
  await user.click(screen.getByRole('button', { name: 'Save skill' }));
  expect(((await screen.findByRole('checkbox', { name: 'Bookings' })) as HTMLInputElement).checked).toBe(true);
  await user.click(screen.getByRole('button', { name: 'Create assistant' }));
  expect(mockApi).toHaveBeenCalledWith(
    '/assistants',
    expect.objectContaining({ body: expect.objectContaining({ skillIds: ['s'] }) }),
  );
});

it('shows saved skills and connections to a viewer without edit or pairing controls', async () => {
  mockApi.mockResolvedValueOnce({
    assistants: [{ ...agent, skillIds: ['s'], connections: ['googlecalendar'] }],
    skills: [{ id: 's', name: 'Bookings', instructions: 'Private' }],
    readOnly: true,
  });
  render(<AssistantsTab apiKey="fixture" />);
  await userEvent.click(await screen.findByText('Skills, plugins and connections'));
  expect(screen.getByText('Bookings')).toBeTruthy();
  expect(screen.getByText('Google Calendar via Composio')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit assistant' })).toBeNull();
  expect(mockApi.mock.calls).toHaveLength(1);
});

it('confirms shared skill deletion, retries failures, and preserves the draft name', async () => {
  const skill = { id: 'shared', name: 'Bookings', instructions: 'Ask for a date' };
  const assistants = [
    { ...agent, name: 'First', skillIds: ['shared'] },
    { ...agent, id: 'b', name: 'Second', skillIds: ['shared'] },
  ];
  let attempts = 0;
  mockApi.mockImplementation(async (path) => {
    if (path === '/assistants') return { assistants, skills: [skill] };
    if (path === '/assistants/skills/shared') {
      if (!attempts++) throw Error('Deletion unavailable');
      return undefined;
    }
    return { state: 'disconnected', qr: null };
  });
  const user = userEvent.setup();
  render(<AssistantsTab apiKey="fixture" />);
  await user.click(await screen.findByRole('button', { name: 'Edit assistant' }));
  const name = screen.getByRole('textbox', { name: 'Name' });
  await user.clear(name);
  await user.type(name, 'Draft');
  const remove = screen.getByRole('button', { name: 'Delete skill Bookings' });
  await user.click(remove);
  expect(await screen.findByText(/2 saved assistants use this skill/)).toBeTruthy();
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  expect(mockApi.mock.calls.filter(([url]) => String(url).includes('/skills/shared'))).toHaveLength(0);
  await user.click(remove);
  await user.click(screen.getByRole('button', { name: 'Delete skill' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Deletion unavailable');
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Bookings deleted.')).toBeTruthy();
  expect((name as HTMLInputElement).value).toBe('Draft');
  expect(screen.queryByRole('checkbox', { name: 'Bookings' })).toBeNull();
});
