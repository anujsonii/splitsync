import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { routeObjects } from '@/app/router';
import { clearDatabase, db } from '@/db/db';
import { resetWriteContext } from '@/db/session';

/**
 * End-to-end through the UI, against the real Dexie database — no mocks.
 *
 * This is the test that proves Phase 2's claim: a person can create a group,
 * add someone who has no account, and record a split expense, with nothing but
 * local storage behind it. Everything here runs with no network of any kind
 * available, which is exactly the situation the app is built for.
 */

function renderApp() {
  const router = createMemoryRouter(routeObjects, { initialEntries: ['/'] });
  return render(<RouterProvider router={router} />);
}

beforeEach(async () => {
  resetWriteContext();
  await db.open();
  await clearDatabase(db);
});

afterEach(async () => {
  await clearDatabase(db);
});

describe('creating a group and splitting an expense, entirely offline', () => {
  it('walks the whole flow', async () => {
    const user = userEvent.setup();
    renderApp();

    // --- create a group -------------------------------------------------
    await user.click(await screen.findByRole('button', { name: /New group/ }));

    const nameField = await screen.findByLabelText('Group name');
    await user.type(nameField, 'Goa trip');
    await user.click(screen.getByRole('button', { name: 'Create group' }));

    // The app navigates into the new group.
    expect(await screen.findByRole('heading', { level: 1, name: /Goa trip/ })).toBeInTheDocument();

    // --- add a guest member ---------------------------------------------
    await user.click(screen.getByRole('tab', { name: 'People' }));
    const memberField = await screen.findByLabelText('Add someone');
    await user.type(memberField, 'Asha');
    await user.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => {
      expect(screen.getByText('Asha')).toBeInTheDocument();
    });
    // A guest needs no account — the whole point.
    expect(screen.getAllByText('Guest').length).toBeGreaterThan(0);

    // --- add an expense split between the two ---------------------------
    await user.click(screen.getByRole('tab', { name: 'Expenses' }));
    await user.click(await screen.findByRole('button', { name: /Add expense/ }));

    await user.type(await screen.findByLabelText('Description'), 'Dinner at Pind');
    await user.type(screen.getByLabelText('Amount'), '1000');

    // The split editor shows the live preview: ₹1,000 between two people.
    await waitFor(() => {
      expect(screen.getByText('The shares add up exactly.')).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Add expense' }));

    // --- it is listed, and it is in the database ------------------------
    await waitFor(() => {
      expect(screen.getByText('Dinner at Pind')).toBeInTheDocument();
    });
    // Scoped to the row: the same amount also appears in the group header.
    const row = screen.getByText('Dinner at Pind').closest('li');
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getByText('₹1,000')).toBeInTheDocument();
    expect(within(row as HTMLElement).getByText(/paid ·/)).toBeInTheDocument();

    // `deleted` alone is not an index on expenses — only [group_id+deleted]
    // is — so this filters in memory, which is fine for a test.
    const stored = await db.expenses.filter((row) => row.deleted === 0).toArray();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.amount_paise).toBe(100_000);

    const splits = await db.expense_splits.filter((row) => row.deleted === 0).toArray();
    expect(splits).toHaveLength(2);
    expect(splits.reduce((sum, split) => sum + split.amount_paise, 0)).toBe(100_000);

    // --- and every change is queued for sync ----------------------------
    const outbox = await db.outbox.toArray();
    expect(outbox.map((entry) => entry.table)).toEqual([
      'groups',
      'group_members',
      'group_members',
      'expenses',
      'expense_splits',
      'expense_splits',
    ]);
    // Nothing has been pushed: there is no backend until Phase 4.
    expect(outbox.every((entry) => entry.attempts === 0)).toBe(true);
  }, 20_000);

  it('refuses to save an expense whose exact shares do not add up', async () => {
    const user = userEvent.setup();
    renderApp();

    await user.click(await screen.findByRole('button', { name: /New group/ }));
    await user.type(await screen.findByLabelText('Group name'), 'Flat 302');
    await user.click(screen.getByRole('button', { name: 'Create group' }));
    await screen.findByRole('heading', { level: 1, name: /Flat 302/ });

    await user.click(screen.getByRole('tab', { name: 'People' }));
    await user.type(await screen.findByLabelText('Add someone'), 'Ravi');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => {
      expect(screen.getByText('Ravi')).toBeInTheDocument();
    });

    await user.click(screen.getByRole('tab', { name: 'Expenses' }));
    await user.click(await screen.findByRole('button', { name: /Add expense/ }));
    await user.type(await screen.findByLabelText('Description'), 'Electricity');
    await user.type(screen.getByLabelText('Amount'), '1000');

    // Switch to exact amounts and under-assign one of them.
    await user.click(screen.getByRole('tab', { name: 'Exact' }));
    const dialog = screen.getByRole('dialog');
    const shareInputs = within(dialog).getAllByLabelText(/'s share$/);
    expect(shareInputs.length).toBe(2);
    await user.clear(shareInputs[1] as HTMLElement);
    await user.type(shareInputs[1] as HTMLElement, '100');

    await waitFor(() => {
      expect(screen.getByText(/must add up to the total/)).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Add expense' }));

    // Still open, nothing written.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(await db.expenses.count()).toBe(0);
  }, 20_000);
});
