/** Exercise QR pairing through the dashboard without contacting WhatsApp or publishing pairing material. */
import { afterEach, it, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AssistantWhatsApp from '@/components/dashboard/assistant-whatsapp';
import type { api } from '@/lib/api-client';

const mockApi = vi.hoisted(() => vi.fn<typeof api>());
vi.mock('@/lib/api-client', async (actual) => ({
  ...(await actual<typeof import('@/lib/api-client')>()),
  api: (path: string, options: Parameters<typeof api>[1]) =>
    path.endsWith('/reply-policy') ? Promise.resolve({ mode: 'nobody', numbers: [] }) : mockApi(path, options),
}));
afterEach(() => {
  cleanup();
  mockApi.mockReset();
});

it('shows the administrator a scannable QR and removes it after unlinking', async () => {
  mockApi
    .mockResolvedValueOnce({ state: 'disconnected', qr: null, canPair: true })
    .mockResolvedValueOnce({ state: 'pairing', qr: 'test-only' })
    .mockResolvedValueOnce(undefined);
  render(<AssistantWhatsApp apiKey="fixture" id="muse" />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Link WhatsApp number' }));
  expect(await screen.findByTitle('WhatsApp device pairing code')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Cancel pairing' }));
  expect(await screen.findByRole('button', { name: 'Link WhatsApp number' })).toBeTruthy();
  expect(screen.queryByTitle('WhatsApp device pairing code')).toBeNull();
});

it('shows connection status to an operator without offering device administration', async () => {
  mockApi.mockResolvedValueOnce({ state: 'ready', qr: null, canPair: false });
  render(<AssistantWhatsApp apiKey="operator" id="muse" />);
  expect(await screen.findByText('Connected')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

it('discards a pending status response after cancelling its pairing window', async () => {
  vi.useFakeTimers();
  try {
    const row = { state: 'pairing', qr: 'test', canPair: true };
    const pending = Promise.withResolvers<typeof row>();
    mockApi.mockResolvedValueOnce(row).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(undefined);
    await act(async () => {
      render(<AssistantWhatsApp apiKey="fixture" id="muse" />);
    });
    await act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel pairing' }));
    });
    await act(async () => {
      pending.resolve(row);
    });
    expect(screen.queryByTitle('WhatsApp device pairing code')).toBeNull();
    expect(screen.getByText('Disconnected')).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('clears a lost cancellation response when status confirms the device disconnected', async () => {
  vi.useFakeTimers();
  try {
    mockApi
      .mockResolvedValueOnce({ state: 'pairing', qr: 'test', canPair: true })
      .mockRejectedValueOnce(new Error('Response lost'))
      .mockResolvedValueOnce({ state: 'disconnected', qr: null, canPair: true });
    await act(async () => {
      render(<AssistantWhatsApp apiKey="fixture" id="muse" />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel pairing' }));
    });
    expect(screen.getByRole('alert').textContent).toContain('Response lost');
    await act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTitle('WhatsApp device pairing code')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps a reply-policy draft across a network polling failure and clears it when admin access is lost', async () => {
  vi.useFakeTimers();
  try {
    mockApi
      .mockResolvedValueOnce({ state: 'ready', qr: null, canPair: true })
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce({ state: 'ready', qr: null, canPair: false });
    await act(async () => {
      render(<AssistantWhatsApp apiKey="fixture" id="muse" />);
    });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'allowlist' } });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '+44 7700' } });
    await act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('+44 7700');
    await act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
    expect(screen.queryByRole('textbox')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
