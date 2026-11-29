/** Verify the admin's reply policy draft survives rejects and shows the canonical saved list. */
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '@/lib/api-client';
import WhatsAppPolicy from '@/components/dashboard/assistant-whatsapp-policy';
vi.mock('@/lib/api-client', async (actual) => ({
  ...(await actual<typeof import('@/lib/api-client')>()),
  api: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('preserves a rejected list and shows normalized numbers only after a successful save', async () => {
  const key = 'admin';
  const user = userEvent.setup();
  const mock = vi.mocked(api);
  mock
    .mockResolvedValueOnce({ mode: 'nobody', numbers: [] })
    .mockRejectedValueOnce(new Error('Enter an international phone number on line 1.'))
    .mockResolvedValueOnce({ mode: 'allowlist', numbers: ['+447700900123'] });
  render(<WhatsAppPolicy id="owned" apiKey={key} />);
  await user.selectOptions(await screen.findByRole('combobox'), 'allowlist');
  expect(screen.getByText(/An empty list allows no replies/)).toBeTruthy();
  const numbers = screen.getByRole('textbox', { name: 'Allowed phone numbers' });
  await user.type(numbers, 'invalid');
  await user.click(screen.getByRole('button', { name: 'Save reply settings' }));
  expect((await screen.findByRole('alert')).textContent).toContain('line 1');
  expect((numbers as HTMLTextAreaElement).value).toBe('invalid');
  await user.clear(numbers);
  await user.type(numbers, '+44 7700 900123');
  await user.click(screen.getByRole('button', { name: 'Save reply settings' }));
  expect(await screen.findByText('Reply settings saved.')).toBeTruthy();
  expect((numbers as HTMLTextAreaElement).value).toBe('+447700900123');
  expect(mock).toHaveBeenLastCalledWith('/assistants/owned/whatsapp/reply-policy', {
    key,
    method: 'PUT',
    body: { mode: 'allowlist', numbers: ['+44 7700 900123'] },
  });
});

it('reloads a clean legacy default on unlink and preserves a draft on the next link transition', async () => {
  const user = userEvent.setup(),
    mock = vi.mocked(api);
  mock.mockResolvedValueOnce({ mode: 'all', numbers: [] }).mockResolvedValue({ mode: 'nobody', numbers: [] });
  const pane = (linked: boolean) => <WhatsAppPolicy id="old" apiKey="admin" linked={linked} />;
  const view = render(pane(true));
  const select = await screen.findByRole<HTMLSelectElement>('combobox');
  expect(select.value).toBe('all');
  view.rerender(pane(false));
  await screen.findByRole('option', { name: 'Nobody', selected: true });
  await user.selectOptions(select, 'allowlist');
  await user.type(screen.getByRole('textbox'), '+44 7700');
  view.rerender(pane(true));
  await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(3));
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('+44 7700');
});
