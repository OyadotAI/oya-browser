/**
 * Unit tests for the project switcher as a user meets it: the list, switching,
 * creating, joining, restoring, deleting, and the keyboard.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { calls, stubFetch, type Answer } from './projects/fake-fetch';

/** The toast spy; stable across renders, as the real one is. */
const toast = vi.fn();
/** The account token useAuth hands out. */
let token: string | null = 't';

vi.mock('@/lib/api', () => ({
  apiUrl: (p: string) => p,
  authHeaders: () => ({}),
  listApiKeys: vi.fn(async () => ({
    keys: [{ id: 'k', prefix: 'oya_ab', project: 'mine', expires_at: '2099-03-04T00:00:00.000Z' }],
  })),
  createApiKey: vi.fn(),
  importApiKey: vi.fn(),
}));
vi.mock('@/components/auth-provider', () => ({ useAuth: () => ({ token }) }));
vi.mock('@/components/dashboard/toast', () => ({ useToast: () => toast }));

import { createApiKey, importApiKey } from '@/lib/api';
import ProjectSwitcher from '@/components/dashboard/project-switcher';

/** The account's projects. */
const PROJECTS = [
  { id: 'mine', name: 'Checkout', role: 'owner', owner: true },
  { id: 'shared', name: 'Support', role: 'viewer' },
];

/** Routes every test starts with: the list, and access to both projects. */
function baseRoutes(): Record<string, Answer> {
  return {
    'GET /auth/projects': [200, PROJECTS],
    'POST /auth/projects/mine/access': [200, { token: 'cred-mine' }],
    'POST /auth/projects/shared/access': [200, { token: 'cred-shared' }],
  };
}

/** Renders the switcher, waits for the first project to open, and opens the popover. */
async function setup(extra: Record<string, Answer> = {}) {
  const fetch = stubFetch({ ...baseRoutes(), ...extra });
  const setApiKey = vi.fn();
  render(<ProjectSwitcher apiKey="" setApiKey={setApiKey} />);
  await waitFor(() => expect(setApiKey).toHaveBeenCalledWith('cred-mine', 'mine'));
  await userEvent.click(screen.getByRole('button', { name: 'Switch project' }));
  return { ...fetch, setApiKey };
}

describe('ProjectSwitcher', () => {
  beforeEach(() => {
    token = 't';
    sessionStorage.clear();
    toast.mockReset();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders nothing for key-only sign-in', () => {
    token = null;
    const { container } = render(<ProjectSwitcher apiKey="k" setApiKey={vi.fn()} />);
    expect(container.innerHTML).toBe('');
  });

  it('lists your projects apart from shared ones, and shows the open one on the button', async () => {
    await setup();
    expect(screen.getByText('Your projects')).toBeTruthy();
    expect(screen.getByText('Shared with you')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Switch project' }).textContent).toContain('Checkout');
    expect(screen.getByLabelText('Selected')).toBeTruthy();
  });

  it('search narrows the list and says when nothing matches', async () => {
    await setup();
    await userEvent.type(screen.getByLabelText('Search projects'), 'zzz');
    expect(screen.getByText('No matching projects')).toBeTruthy();
  });

  it('switching opens the project and says so', async () => {
    const { setApiKey } = await setup();
    await userEvent.click(screen.getByRole('button', { name: /Support/ }));
    await waitFor(() => expect(setApiKey).toHaveBeenLastCalledWith('cred-shared', 'shared'));
    expect(toast).toHaveBeenCalledWith('Switched to Support', 'info');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a failed switch shows the server reason in the popover', async () => {
    await setup({ 'POST /auth/projects/shared/access': [403, { error: 'Access removed' }] });
    await userEvent.click(screen.getByRole('button', { name: /Support/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('Access removed');
  });

  it('creating a project shows its key before anything else', async () => {
    vi.mocked(createApiKey).mockResolvedValueOnce({ key: 'oya_new', project: 'mine' });
    await setup();
    await userEvent.click(screen.getByRole('button', { name: /Create project/ }));
    await userEvent.type(screen.getByPlaceholderText('e.g. Checkout agents'), 'New one');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(((await screen.findByDisplayValue('oya_new')) as HTMLInputElement).readOnly).toBe(true);
    expect(createApiKey).toHaveBeenCalledWith('t', 'New one', null);
    expect(toast).toHaveBeenCalledWith('Project created. Copy your API key below.', 'success');
  });

  it('creating a project with an expiry sends the chosen days', async () => {
    vi.mocked(createApiKey).mockResolvedValueOnce({ key: 'oya_new', project: 'mine' });
    await setup();
    await userEvent.click(screen.getByRole('button', { name: /Create project/ }));
    await userEvent.selectOptions(screen.getByLabelText('API key expires'), '90 days');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await screen.findByDisplayValue('oya_new');
    expect(createApiKey).toHaveBeenCalledWith('t', undefined, 90);
  });

  it('a project’s options show when its key expires', async () => {
    await setup();
    await userEvent.click(screen.getByRole('button', { name: 'Options for Checkout' }));
    expect(await screen.findByText(/^Expires .*2099/)).toBeTruthy();
  });

  it('joining with an invitation code opens the project', async () => {
    const { spy } = await setup({ 'POST /auth/projects/join': [200, { project: 'shared' }] });
    await userEvent.click(screen.getByRole('button', { name: /Join with code/ }));
    await userEvent.type(screen.getByPlaceholderText('Paste the code'), ' INV ');
    await userEvent.click(screen.getByRole('button', { name: 'Join project' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Joined Support', 'success'));
    const join = spy.mock.calls.find(([url]) => url === '/auth/projects/join');
    expect(join?.[1]?.body).toBe(JSON.stringify({ code: 'INV' }));
  });

  describe('transferring a project', () => {
    /** A code expiring 5 Jan 2099, in ms. */
    const EXPIRES = Date.UTC(2099, 0, 5);
    /** What reviewing a transfer code answers. */
    const PREVIEW = {
      project: 'given',
      projectName: 'Payments',
      fromEmail: 'ada@example.com',
      connected: ['OpenAI'],
      expiresAt: EXPIRES,
      planRequired: false,
    };
    /** Opens Join with code and submits `code`. */
    async function enterCode(code: string) {
      await userEvent.click(screen.getByRole('button', { name: /Join with code/ }));
      await userEvent.type(screen.getByPlaceholderText('Paste the code'), code);
      await userEvent.click(screen.getByRole('button', { name: 'Join project' }));
    }

    it('the owner gets a one-time code, warned which connected accounts go with it', async () => {
      const offer = { code: 'xfer_abc', expiresAt: EXPIRES, connected: ['OpenAI', 'Slack'] };
      await setup({ 'POST /auth/projects/mine/transfer': [200, offer] });
      await userEvent.click(screen.getByRole('button', { name: 'Options for Checkout' }));
      await userEvent.click(screen.getByRole('button', { name: 'Transfer Checkout' }));
      await userEvent.click(screen.getByRole('button', { name: 'Create transfer code' }));
      expect(((await screen.findByRole('textbox', { name: 'Transfer code' })) as HTMLInputElement).value).toBe(
        'xfer_abc',
      );
      expect(screen.getByText(/These connected accounts move with the project: OpenAI, Slack/)).toBeTruthy();
    });

    it('a connected desktop app is refused with what to do', async () => {
      await setup({ 'POST /auth/projects/mine/transfer': [409, { code: 'desktop_connected', error: 'x' }] });
      await userEvent.click(screen.getByRole('button', { name: 'Options for Checkout' }));
      await userEvent.click(screen.getByRole('button', { name: 'Transfer Checkout' }));
      await userEvent.click(screen.getByRole('button', { name: 'Create transfer code' }));
      expect((await screen.findByRole('alert')).textContent).toContain('Log out of the Oya app first');
    });

    it('a pending code shows until when it works, and can be cancelled', async () => {
      const pending = [{ ...PROJECTS[0], pendingTransfer: { expiresAt: EXPIRES } }, PROJECTS[1]];
      const { spy } = await setup({
        'GET /auth/projects': [200, pending],
        'DELETE /auth/projects/mine/transfer': [200, { ok: true }],
      });
      await userEvent.click(screen.getByRole('button', { name: 'Options for Checkout' }));
      expect(screen.getByText(/Transfer pending/)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Transfer Checkout' }).textContent).toContain('New transfer code');
      await userEvent.click(screen.getByRole('button', { name: 'Cancel transfer' }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith('Transfer cancelled', 'success'));
      expect(calls(spy)).toContain('DELETE /auth/projects/mine/transfer');
    });

    it('offer and cancel succeed when the list refresh after them fails', async () => {
      const offer = { code: 'xfer_abc', expiresAt: EXPIRES, connected: [] };
      const pending = [{ ...PROJECTS[0], pendingTransfer: { expiresAt: EXPIRES } }, PROJECTS[1]];
      const { routes } = await setup({
        'GET /auth/projects': [200, pending],
        'POST /auth/projects/mine/transfer': [200, offer],
        'DELETE /auth/projects/mine/transfer': [200, { ok: true }],
      });
      routes['GET /auth/projects'] = [500, { error: 'down' }];
      await userEvent.click(screen.getByRole('button', { name: 'Options for Checkout' }));
      await userEvent.click(screen.getByRole('button', { name: 'Cancel transfer' }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith('Transfer cancelled', 'success'));
      await userEvent.click(screen.getByRole('button', { name: 'Transfer Checkout' }));
      await userEvent.click(screen.getByRole('button', { name: 'Create transfer code' }));
      expect(((await screen.findByRole('textbox', { name: 'Transfer code' })) as HTMLInputElement).value).toBe(
        'xfer_abc',
      );
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('a transfer code is reviewed, read from the top, then taken over and opened', async () => {
      const { setApiKey } = await setup({
        'POST /auth/projects/transfer/preview': [200, PREVIEW],
        'POST /auth/projects/transfer/accept': [200, { project: 'given', name: 'Payments' }],
        'POST /auth/projects/given/access': [200, { token: 'cred-given' }],
      });
      await enterCode('xfer_abc');
      const heading = await screen.findByRole('heading', { name: /Take over “Payments” from ada@example.com/ });
      expect(document.activeElement).toBe(heading);
      expect(screen.getByText(/The API key stays the same/)).toBeTruthy();
      expect(screen.getByText(/It uses accounts ada@example.com connected: OpenAI/)).toBeTruthy();
      await userEvent.click(screen.getByRole('button', { name: 'Take over project' }));
      await waitFor(() => expect(setApiKey).toHaveBeenCalledWith('cred-given', 'given'));
      expect(toast).toHaveBeenCalledWith(expect.stringContaining('You own Payments'), 'success');
    });

    it('a paid project for a free account offers an upgrade instead', async () => {
      await setup({ 'POST /auth/projects/transfer/preview': [200, { ...PREVIEW, planRequired: true }] });
      await enterCode('xfer_abc');
      expect((await screen.findByRole('link', { name: 'Upgrade plan' })).getAttribute('href')).toBe(
        '/dashboard/billing',
      );
      expect(screen.queryByRole('button', { name: 'Take over project' })).toBeNull();
    });

    it('an expired code says to ask for a new one', async () => {
      await setup({ 'POST /auth/projects/transfer/preview': [404, { code: 'invalid_transfer', error: 'x' }] });
      await enterCode('xfer_old');
      expect((await screen.findByRole('alert')).textContent).toContain('Ask the owner for a new one');
    });

    it('a project you handed over says who owns it now', async () => {
      const handed = [PROJECTS[0], { ...PROJECTS[1], transferredTo: 'bo@example.com' }];
      await setup({ 'GET /auth/projects': [200, handed] });
      expect(screen.getByText('Transferred to bo@example.com')).toBeTruthy();
    });
  });

  it('restoring refuses a key that belongs to another project', async () => {
    await setup({ 'POST /auth/projects/mine/key': [500, { error: 'sealed', code: 'project_key_unavailable' }] });
    await userEvent.click(screen.getByRole('button', { name: 'Options for Checkout' }));
    await userEvent.click(screen.getByRole('button', { name: 'Copy API key for Checkout' }));
    await userEvent.click(await screen.findByRole('button', { name: /Restore with API key/ }));
    await userEvent.type(screen.getByPlaceholderText('Paste your API key'), 'wrong-key');
    await userEvent.click(screen.getByRole('button', { name: 'Restore access' }));
    expect((await screen.findByRole('alert')).textContent).toContain('That key doesn’t belong to Checkout');
    expect(importApiKey).not.toHaveBeenCalled();
  });

  it('a shared project with an unreadable key points at its owner', async () => {
    await setup({ 'POST /auth/projects/shared/access': [500, { code: 'project_key_unavailable' }] });
    await userEvent.click(screen.getByRole('button', { name: /Support/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('Ask the project owner');
  });

  it('deleting the open project stops its browsers and opens another', async () => {
    const { spy, setApiKey } = await setup({ 'DELETE /auth/projects/mine': [200, {}] });
    await userEvent.click(screen.getByRole('button', { name: 'Options for Checkout' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete Checkout' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete project' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Checkout deleted', 'success'));
    expect(calls(spy)).toContain('DELETE /auth/projects/mine');
    expect(setApiKey).toHaveBeenCalledWith('', null);
  });

  it('Escape closes the popover and returns focus to the button', async () => {
    await setup();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Switch project' }));
  });

  it('arrow keys move between projects and wrap around', async () => {
    await setup();
    const options = screen
      .getAllByRole('button', { name: /Checkout|Support/ })
      .filter((b) => b.hasAttribute('data-project-option'));
    options[0].focus();
    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(options[1]);
  });

  it('a click outside closes the popover', async () => {
    await setup();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
