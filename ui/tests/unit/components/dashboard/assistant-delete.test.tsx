/** Exercise confirmed deletion from the project workspace, including keyboard recovery and a lost response. */
import { afterEach, expect, it, vi } from 'vitest';
import { render, screen, cleanup, within, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api, ApiError } from '@/lib/api-client';
import AssistantsTab from '@/components/dashboard/assistants-tab';
vi.mock('@/lib/api-client', async (actual) => ({
  ...(await actual<typeof import('@/lib/api-client')>()),
  api: vi.fn(),
}));
const rows = ['Muse', 'Fo', 'Instinct'].map((name) => ({ id: name.toLowerCase(), name, instructions: 'Be brief' }));
afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
});
function workspace(items = rows, readOnly = false, erase = async () => null) {
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (options.method === 'DELETE') return erase();
    if (path === '/assistants') return { assistants: items, readOnly };
    return { state: 'disconnected', qr: null };
  });
  render(<AssistantsTab apiKey="fixture" />);
  return userEvent.setup();
}
const deletes = () => vi.mocked(api).mock.calls.filter(([, o]) => o.method === 'DELETE');
const open = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole('button', { name: 'Delete assistant' }));
  return within(screen.getByRole('dialog'));
};
it('opens on Cancel and restores focus without deleting when dismissed', async () => {
  const user = workspace();
  const opener = await screen.findByRole('button', { name: 'Delete assistant' });
  const dialog = await open(user);
  expect(screen.getByRole('dialog', { name: 'Delete “Muse”?' })).toBeTruthy();
  expect(document.activeElement).toBe(dialog.getByRole('button', { name: 'Cancel' }));
  await user.keyboard('{Escape}');
  expect(deletes()).toHaveLength(0);
  expect(document.activeElement).toBe(opener);
});
it.each([
  ['Fo', 'Instinct'],
  ['Instinct', 'Fo'],
])('deletes %s once, announces success and focuses %s', async (target, next) => {
  let resolve!: () => void;
  const user = workspace(rows, false, async () => {
    await new Promise<void>((r) => {
      resolve = r;
    });
    return null;
  });
  await user.click(await screen.findByRole('button', { name: target }));
  const dialog = await open(user);
  const confirm = dialog.getByRole('button', { name: 'Delete assistant' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(deletes()).toEqual([['/assistants/' + target.toLowerCase(), { key: 'fixture', method: 'DELETE' }]]);
  resolve();
  await waitFor(() => expect(screen.queryByRole('button', { name: target })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: next })));
  expect(screen.getByText(target + ' deleted.')).toBeTruthy();
});
it('keeps a failed deletion retryable; a verified 404 restores the first-assistant form', async () => {
  const items = rows.slice(0, 1);
  const erase = vi
    .fn()
    .mockRejectedValueOnce(new Error('Connection lost'))
    .mockImplementationOnce(async () => {
      items.pop();
      throw new ApiError('Already removed', 404, {});
    });
  const user = workspace(items, false, erase);
  const dialog = await open(user);
  await user.click(dialog.getByRole('button', { name: 'Delete assistant' }));
  expect((await dialog.findByRole('alert')).textContent).toBe('Connection lost');
  expect(screen.getByRole('button', { name: 'Muse' })).toBeTruthy();
  await user.click(dialog.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Name')));
  expect(screen.getByRole('form', { name: 'Create your first assistant' })).toBeTruthy();
  expect(deletes()).toHaveLength(2);
});
it('hides deletion from read-only users', async () => {
  workspace(rows, true);
  await screen.findByRole('heading', { name: 'Muse' });
  expect(screen.queryByRole('button', { name: 'Delete assistant' })).toBeNull();
});

it('ignores an older overview after deletion during a credential refresh', async () => {
  const items = [rows[0]];
  let finishOld!: () => void;
  let fetching = 0;
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (options.method === 'DELETE') {
      items.pop();
      return null;
    }
    if (path !== '/assistants') return { state: 'disconnected' };
    const snapshot = [...items];
    if (++fetching === 2)
      await new Promise<void>((r) => {
        finishOld = r;
      });
    return { assistants: snapshot };
  });
  const view = render(<AssistantsTab apiKey="key-a" />);
  const user = userEvent.setup();
  await screen.findByRole('button', { name: 'Muse' });
  view.rerender(<AssistantsTab apiKey="key-b" />);
  const dialog = await open(user);
  await user.click(dialog.getByRole('button', { name: 'Delete assistant' }));
  await screen.findByLabelText('Name');
  finishOld();
  await waitFor(() => expect(fetching).toBe(3));
  expect(screen.queryByRole('button', { name: 'Muse' })).toBeNull();
});
it('uses the refreshed project list when another builder added an assistant after a lost delete response', async () => {
  const items = [rows[0]];
  const user = workspace(items, false, async () => {
    items.splice(0, 1, rows[1]);
    throw new ApiError('Already removed', 404, {});
  });
  const dialog = await open(user);
  await user.click(dialog.getByRole('button', { name: 'Delete assistant' }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fo' })));
  expect(screen.getByRole('heading', { name: 'Fo' })).toBeTruthy();
});
