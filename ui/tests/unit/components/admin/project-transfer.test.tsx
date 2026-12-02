/**
 * An admin's project transfer: the owned projects listed with what blocks or
 * changes a move, the recipient found by email, a required reason, the
 * confirmation's warnings, and refusals told in words that say what to do.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OwnedProjects } from '@/components/admin/project-transfer';
import type { Found, OwnedProject } from '@/components/admin/types';
import type { AdminState } from '@/components/admin/use-admin';

afterEach(cleanup);

/** A person as the lookup answers, with `projects` owned and on `plan`. */
const person = (id: string, plan = 'free', projects: OwnedProject[] = []): Found => ({
  generated_at: '2026-12-02T12:00:00Z',
  granularity: 'hourly_buckets',
  profile: { id, email: `${id}@example.com`, display_name: id.toUpperCase() },
  standing: { plan, status: null, since: '2026-12-01' },
  used: {},
  subscription: null,
  keys: [],
  projects,
});

/** An owned project. */
const project = (changes: Partial<OwnedProject> = {}): OwnedProject => ({
  id: 'prj_1',
  name: 'Payments',
  created_at: '2026-11-01T00:00:00Z',
  connected: ['OpenAI'],
  desktop_connected: false,
  pending_transfer_expires_at: null,
  ...changes,
});

/** Renders alice's projects with mock admin actions; `found` is who a recipient lookup finds. */
function setup(owned = [project()], found: Found | Error = person('bob')) {
  const lookup = vi.fn(async () => {
    if (found instanceof Error) throw found;
    return found;
  });
  const transfer = vi.fn().mockResolvedValue({ project: 'prj_1', name: 'Payments' });
  const changed = vi.fn();
  const s = { lookup, transfer, scope: { current: true, authenticated: true } } as unknown as AdminState;
  render(<OwnedProjects s={s} p={person('alice', 'developer', owned)} changed={changed} />);
  return { transfer, changed };
}

/** Opens the transfer panel for Payments and finds `email`. */
async function pick(email = 'bob@example.com') {
  fireEvent.click(screen.getByRole('button', { name: 'Transfer Payments' }));
  fireEvent.change(screen.getByLabelText('New owner’s email'), { target: { value: email } });
  fireEvent.click(screen.getByRole('button', { name: 'Find' }));
}

describe('admin project transfer', () => {
  it('lists owned projects with a connected desktop and a pending code, or says there are none', () => {
    setup([project({ desktop_connected: true, pending_transfer_expires_at: '2026-12-09T00:00:00Z' })]);
    expect(screen.getByText('Desktop app connected')).toBeTruthy();
    expect(screen.getByText(/Code pending until/)).toBeTruthy();
    cleanup();
    setup([]);
    expect(screen.getByText('This account owns no projects.')).toBeTruthy();
  });

  it('moves a project once a recipient is found and a reason is given, then refreshes the customer', async () => {
    const { transfer, changed } = setup();
    await pick();
    expect(await screen.findByText(/BOB · bob@example.com · Plan: free/)).toBeTruthy();
    expect(screen.getByText(/alice@example.com is not asked and won’t be notified/)).toBeTruthy();
    expect(screen.getByText(/These connected accounts move with the project: OpenAI/)).toBeTruthy();
    expect(screen.getByText(/bob@example.com is on the Free plan/)).toBeTruthy();
    const submit = screen.getByRole('button', { name: 'Transfer project' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Reason (required)'), { target: { value: ' Owner left ' } });
    fireEvent.click(submit);
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(transfer).toHaveBeenCalledWith('prj_1', { fromUserId: 'alice', toUserId: 'bob', reason: 'Owner left' });
    expect(screen.getByRole('status').textContent).toContain('“Payments” now belongs to bob@example.com');
  });

  it('will not move a project to its own owner, or while a desktop app is connected', async () => {
    setup([project({ desktop_connected: true })], person('alice'));
    await pick('alice@example.com');
    expect(await screen.findByText('That’s the current owner. Enter a different account.')).toBeTruthy();
    expect(screen.getByText(/Oya desktop app is connected to this project/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Reason (required)'), { target: { value: 'x' } });
    expect((screen.getByRole('button', { name: 'Transfer project' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('lets the admin change the recipient without showing an error for the cleared field', async () => {
    setup();
    await pick();
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
    expect(screen.getByLabelText('New owner’s email')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('starts each project’s panel with no recipient', async () => {
    setup([project(), project({ id: 'prj_2', name: 'Support' })]);
    await pick();
    await screen.findByText(/BOB · bob@example.com/);
    fireEvent.click(screen.getByRole('button', { name: 'Transfer Support' }));
    await waitFor(() => expect(screen.getByLabelText('New owner’s email')).toBeTruthy());
    expect(screen.queryByText(/Transfer “Support” to/)).toBeNull();
  });

  it('says when nobody has the email, and closes on Escape', async () => {
    setup([project()], new Error('Account not found'));
    await pick('nobody@example.com');
    expect((await screen.findByRole('alert')).textContent).toContain('They need to sign up first');
    fireEvent.keyDown(screen.getByLabelText('New owner’s email'), { key: 'Escape' });
    expect(screen.queryByLabelText('New owner’s email')).toBeNull();
  });

  it('tells a refusal in words, keeps the reason, and refreshes when the outcome is unknown', async () => {
    const { transfer, changed } = setup();
    transfer.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'not_found', status: 404 }));
    await pick();
    await screen.findByText(/BOB · bob@example.com/);
    fireEvent.change(screen.getByLabelText('Reason (required)'), { target: { value: 'Ticket 9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Transfer project' }));
    expect((await screen.findByText(/changed owner\. Refresh the customer/)).textContent).toBeTruthy();
    expect((screen.getByLabelText('Reason (required)') as HTMLInputElement).value).toBe('Ticket 9');
    expect(changed).not.toHaveBeenCalled();
    transfer.mockRejectedValueOnce(Object.assign(new Error('Bad gateway'), { status: 502 }));
    fireEvent.click(screen.getByRole('button', { name: 'Transfer project' }));
    expect(await screen.findByText('Couldn’t confirm the transfer. Refreshing…')).toBeTruthy();
    expect(changed).toHaveBeenCalledOnce();
  });
});
