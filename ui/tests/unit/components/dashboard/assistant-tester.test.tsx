/** The tester shows the assistant's reaction on the contact's own message, and nothing when there is none. */
import { afterEach, expect, it, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '@/lib/api-client';
import AssistantTester from '@/components/dashboard/assistant-tester';
vi.mock('@/lib/api-client', async (actual) => ({
  ...(await actual<typeof import('@/lib/api-client')>()),
  api: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
});
/** Send one test message that the server answers with `turn`. */
async function send(turn: Record<string, unknown>) {
  vi.mocked(api).mockResolvedValue({ id: 't1', state: 'completed', ...turn });
  render(<AssistantTester apiKey="fixture" id="muse" focus={false} />);
  const user = userEvent.setup();
  await user.type(screen.getByRole('textbox'), 'Thanks, booked!');
  await user.click(screen.getByRole('button', { name: /send/i }));
  await screen.findByText(String(turn.reply));
}
it("pins the assistant's reaction to the sent message", async () => {
  await send({ reply: 'See you there.', reaction: '🎉' });
  expect(screen.getByRole('img', { name: 'Assistant reacted 🎉' }).textContent).toBe('🎉');
});
it('shows no reaction when the assistant did not react', async () => {
  await send({ reply: 'The class is at 18:00.' });
  expect(screen.queryByRole('img')).toBeNull();
});
