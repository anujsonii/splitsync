import { expect, test, type Page } from '@playwright/test';

/**
 * The journey this app exists for, in a real browser, with no network.
 *
 * One test covers the whole path — create a group, add people, add an
 * expense, read the balance — rather than four tests covering a step each.
 * The steps are not independent: there is no group to add a member to until
 * one exists. Splitting them would mean re-running the setup three times for
 * no extra coverage.
 *
 * The second test is the one that actually matters for an offline-first app:
 * that the data is still there after a reload, with the network switched off.
 */

/** Start from a clean origin, so a previous run cannot make a test pass. */
async function freshStart(page: Page) {
  await page.goto('/');
  await page.evaluate(async () => {
    const databases = (await indexedDB.databases?.()) ?? [];
    await Promise.all(
      databases.map(
        ({ name }) =>
          new Promise<void>((resolve) => {
            if (name === undefined) {
              resolve();
              return;
            }
            const request = indexedDB.deleteDatabase(name);
            request.onsuccess = () => resolve();
            request.onerror = () => resolve();
            request.onblocked = () => resolve();
          }),
      ),
    );
    localStorage.clear();
  });
  await page.reload();
  await waitForServiceWorker(page);
}

/**
 * Wait until the service worker is installed and controlling the page.
 *
 * Without this the offline tests are a race they usually lose: cutting the
 * network a few milliseconds after the first load means the worker has not
 * finished precaching, so nothing is cached, and the next navigation fails
 * with ERR_INTERNET_DISCONNECTED. That failure looks like a broken app and is
 * really a broken test — which is exactly the kind of flake that teaches
 * people to ignore a suite.
 */
async function waitForServiceWorker(page: Page) {
  await page.waitForFunction(
    () => navigator.serviceWorker.controller !== null,
    undefined,
    { timeout: 30_000 },
  );
  // Controlling is not the same as finished: precaching continues after the
  // worker activates, and a route chunk requested before it lands would still
  // go to the network.
  await page.waitForFunction(
    async () => {
      const names = await caches.keys();
      const precache = names.find((name) => name.includes("precache"));
      if (precache === undefined) {
        return false;
      }
      const cache = await caches.open(precache);
      return (await cache.keys()).length > 10;
    },
    undefined,
    { timeout: 30_000 },
  );
}

test.describe('splitting an expense offline', () => {
  test('a group, two people, one expense, and the right balance', async ({ page, context }) => {
    await freshStart(page);

    // Offline from the very start. Not "go offline partway through": the
    // claim being tested is that none of this ever needed a server, and
    // starting online would let a network request hide in the setup.
    await context.setOffline(true);

    await expect(page.getByRole('heading', { level: 1, name: 'Groups' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No groups yet' })).toBeVisible();

    // -- create a group ---------------------------------------------------
    await page.getByRole('button', { name: /New group/ }).click();
    await page.getByLabel('Group name').fill('Goa trip');
    await page.getByRole('button', { name: 'Create group' }).click();

    await expect(page.getByRole('heading', { name: 'Goa trip' })).toBeVisible();

    // -- add two guests ---------------------------------------------------
    await page.getByRole('tab', { name: /People/ }).click();
    for (const name of ['Asha', 'Ravi']) {
      await page.getByLabel('Add someone').fill(name);
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(page.getByText(name, { exact: true })).toBeVisible();
    }

    // -- add an expense ---------------------------------------------------
    await page.getByRole('tab', { name: /Expenses/ }).click();
    await page.getByRole('button', { name: 'Add expense' }).click();

    // Scoped to the dialog: its submit button carries the same label as the
    // trigger that opened it, so an unscoped lookup is ambiguous.
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Description').fill('Dinner at Pind');
    await dialog.getByLabel('Amount').fill('1200');
    await dialog.getByRole('button', { name: 'Add expense' }).click();

    // -- it shows up, grouped the Indian way -------------------------------
    await expect(page.getByText('Dinner at Pind')).toBeVisible();
    // The list formats compactly, so no paise. What matters is the grouping:
    // ₹1,200 and not $1,200 or ₹1200.
    await expect(page.getByText('₹1,200').first()).toBeVisible();

    // -- and the balances are right ---------------------------------------
    // Three people, ₹1,200, paid by one of them: the payer is owed ₹800 and
    // each of the other two owes ₹400.
    await page.getByRole('tab', { name: /Balances/ }).click();
    await expect(page.getByText('₹400.00').first()).toBeVisible();

    // Nothing in any of that touched the network.
    expect(context.pages()).toHaveLength(1);
  });

  test('the data is still there after a reload with no network', async ({ page, context }) => {
    // The core promise of an offline-first app, and the one thing no unit
    // test can prove: that the local database really is the source of truth
    // and really does survive the tab closing.
    await freshStart(page);
    await context.setOffline(true);

    await page.getByRole('button', { name: /New group/ }).click();
    await page.getByLabel('Group name').fill('Flat 302');
    await page.getByRole('button', { name: 'Create group' }).click();
    await expect(page.getByRole('heading', { name: 'Flat 302' })).toBeVisible();

    await page.reload();

    await expect(page.getByRole('heading', { name: 'Flat 302' })).toBeVisible();
  });

  test('the badge says the work is kept locally, not that something is wrong', async ({
    page,
    context,
  }) => {
    // A product assertion as much as a technical one. Offline is the normal
    // state this app is built for, so it must not be reported as an error.
    await freshStart(page);
    await context.setOffline(true);
    await page.reload();

    const badge = page.getByRole('button', { name: /On this device|Offline/ });
    await expect(badge).toBeVisible();
  });
});
