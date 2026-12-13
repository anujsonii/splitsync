import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { routeObjects } from '@/app/router';
import { clearDatabase, db } from '@/db/db';
import { resetWriteContext } from '@/db/session';

/**
 * The settle-up journey through the real UI: expense → balances → payment
 * recorded → group square. Still entirely offline.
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

async function createGroupWithGuestAndExpense(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: /New group/ }));
  await user.type(await screen.findByLabelText('Group name'), 'Goa trip');
  await user.click(screen.getByRole('button', { name: 'Create group' }));
  await screen.findByRole('heading', { level: 1, name: /Goa trip/ });

  await user.click(screen.getByRole('tab', { name: 'People' }));
  await user.type(await screen.findByLabelText('Add someone'), 'Asha');
  await user.click(screen.getByRole('button', { name: 'Add' }));
  await waitFor(() => {
    expect(screen.getByText('Asha')).toBeInTheDocument();
  });

  await user.click(screen.getByRole('tab', { name: 'Expenses' }));
  await user.click(await screen.findByRole('button', { name: /Add expense/ }));
  await user.type(await screen.findByLabelText('Description'), 'Dinner');
  await user.type(screen.getByLabelText('Amount'), '900');
  await user.click(screen.getByRole('button', { name: 'Add expense' }));
  await waitFor(() => {
    expect(screen.getByText('Dinner')).toBeInTheDocument();
  });
}

describe('settling up', () => {
  it('shows balances, suggests one payment, and clears it when marked paid', async () => {
    const user = userEvent.setup();
    renderApp();
    await createGroupWithGuestAndExpense(user);

    await user.click(screen.getByRole('tab', { name: 'Balances' }));

    // ₹900 paid by one of two people: the other owes ₹450.
    expect(await screen.findByText('Who owes what')).toBeInTheDocument();
    expect(screen.getAllByText('₹450.00').length).toBeGreaterThan(0);
    expect(screen.getByText('One payment clears the group.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Settle' }));

    const dialog = await screen.findByRole('dialog');
    // The honesty notice is not optional.
    expect(
      within(dialog).getByText(/cannot check whether a payment went through/),
    ).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Amount')).toHaveValue('450.00');

    await user.click(within(dialog).getByRole('button', { name: 'Mark as paid' }));

    await waitFor(() => {
      expect(screen.getByText('Everyone is square.')).toBeInTheDocument();
    });

    const settlements = await db.settlements.filter((row) => row.deleted === 0).toArray();
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.amount_paise).toBe(45_000);
  }, 25_000);

  it('explains when the payee has no UPI ID instead of offering a dead button', async () => {
    const user = userEvent.setup();
    renderApp();
    await createGroupWithGuestAndExpense(user);

    await user.click(screen.getByRole('tab', { name: 'Balances' }));
    await user.click(await screen.findByRole('button', { name: 'Settle' }));

    const dialog = await screen.findByRole('dialog');
    // The guest is the payer here, and the creator has no UPI ID saved yet.
    expect(within(dialog).getByText(/has not added a UPI ID/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('link', { name: /Pay via UPI/ })).not.toBeInTheDocument();
  }, 25_000);
});
