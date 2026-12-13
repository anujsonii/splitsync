import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Do the overlays open where a person can actually see them?
 *
 * This file exists because of a bug that every other kind of test passed.
 * shadcn/ui ships its components in the React 19 style, where `ref` is an
 * ordinary prop; this project is on React 18, where it is not, so a `ref`
 * handed to `Button` was silently dropped. Radix uses that ref to find the
 * element it anchors a popover to. The menu still mounted, still held its
 * item, and was still "visible" to a DOM query — Floating UI had simply
 * parked it at `translate(0, -200%)`, off the top-left corner of the screen.
 * The trigger looked dead.
 *
 * A jsdom test cannot catch that: jsdom has no layout, so every element is at
 * the origin and every assertion about position is vacuous. Only a real
 * browser can say where something ended up, which is why this is an e2e test
 * and why it asserts on geometry rather than on visibility.
 */

interface Box {
  readonly x: number;
  readonly y: number;
}

/**
 * Where the trigger is, measured *before* it is clicked.
 *
 * Radix marks everything outside an open overlay `aria-hidden`, so a
 * role-based locator for the trigger stops resolving the moment the overlay
 * it opened is on screen. Measuring first avoids that.
 */
async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  expect(box, 'the element has no box at all').not.toBeNull();
  return box ?? { x: 0, y: 0 };
}

/** Fail unless the element is on screen and near the control that opened it. */
async function opensNear(page: Page, overlay: Locator, anchor: Box) {
  const box = await overlay.boundingBox();
  const viewport = page.viewportSize();
  expect(box, 'the overlay has no box at all').not.toBeNull();
  expect(viewport).not.toBeNull();
  if (box === null || viewport === null) {
    return;
  }

  // On screen. `translate(0, -200%)` fails here and nowhere else.
  expect(box.y, 'above the top of the window').toBeGreaterThanOrEqual(0);
  expect(box.x, 'left of the window').toBeGreaterThanOrEqual(0);
  expect(box.y, 'below the bottom of the window').toBeLessThan(viewport.height);
  expect(box.x, 'right of the window').toBeLessThan(viewport.width);

  // And anchored: a popover that opens in the opposite corner is as useless
  // as one that opens off screen, and would pass the checks above.
  const gap = Math.hypot(box.x - anchor.x, box.y - anchor.y);
  expect(gap, 'nowhere near the control that opened it').toBeLessThan(
    Math.max(viewport.width, viewport.height) / 2,
  );
}

async function createGroup(page: Page, name: string) {
  await page.goto('/');
  await page.getByRole('button', { name: /New group/ }).click();
  await page.getByLabel('Group name').fill(name);
  await page.getByRole('button', { name: 'Create group' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
}

test.describe('overlays', () => {
  test('the group actions menu opens under its button', async ({ page }) => {
    await createGroup(page, 'Overlay trip');

    const trigger = page.getByRole('button', { name: 'Group actions' });
    const anchor = await boxOf(trigger);
    await trigger.click();

    const item = page.getByRole('menuitem', { name: 'Delete group' });
    await expect(item).toBeVisible();
    await opensNear(page, item, anchor);
  });

  test('and its items do what they say', async ({ page }) => {
    // The other half of the same bug: a menu nobody can reach is also a menu
    // nobody can prove works.
    await createGroup(page, 'Doomed trip');

    await page.getByRole('button', { name: 'Group actions' }).click();
    await page.getByRole('menuitem', { name: 'Delete group' }).click();

    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: /Delete/ }).click();

    await expect(page.getByRole('heading', { level: 1, name: 'Groups' })).toBeVisible();
    await expect(page.getByText('Doomed trip')).toHaveCount(0);
  });

  test('a select inside a dialog opens over the dialog', async ({ page }) => {
    // Selects anchor through the same machinery, and one stacked inside a
    // modal is the case most likely to be positioned or layered wrongly.
    await createGroup(page, 'Select trip');
    await page.getByRole('button', { name: 'Add expense' }).click();

    const dialog = page.getByRole('dialog');
    const trigger = dialog.getByRole('combobox').first();
    const anchor = await boxOf(trigger);
    await trigger.click();

    const option = page.getByRole('option').first();
    await expect(option).toBeVisible();
    await opensNear(page, option, anchor);
  });
});
