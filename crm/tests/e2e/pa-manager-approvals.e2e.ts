import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, open, pillsHaveIconAndWord } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Payment approval (contract batch 3, section 8.2), gallery part: the
 * Manager's "Supplier payments" group on Approvals (pa-manager states in
 * src/app/preview/[state]/pa-desk-states.tsx, synthetic props and stand-in
 * actions). A Branch Manager may approve on Deals they sell, never their own
 * request (owner answer); the database refuses it anyway.
 *
 *   - The group comes second, after costs above budget, with ten columns.
 *   - Customer money is words and an icon, never a figure.
 *   - Approve gives the done line; Return asks for a reason first.
 *   - Own request: no buttons, "Your own request. Another Manager decides."
 *   - axe at 1440 and 390, one h1, no sideways scroll at 390 and 200 % zoom.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = ['pa-manager', 'pa-manager-own-only', 'pa-manager-empty'];

async function openReady(page: Page, state: string) {
  await open(page, state);
  await waitForHydration(page);
}

accessibilitySuite('PA Manager approvals: accessibility', STATES);

test.describe('PA Manager approvals: Supplier payments', () => {
  test('one table with the ten columns; the customer money in words', async ({ page }) => {
    await openReady(page, 'pa-manager');
    const group = page.locator('section[data-group="supplier_payments"]');
    await expect(group.getByRole('heading', { level: 3, name: /^Supplier payments/ })).toBeVisible();
    // The group's one table (its scroll region is labelled "Supplier payments"; the table itself has no name).
    const table = group.getByRole('table');
    for (const name of ['Request', 'Deal', 'Supplier and service', 'Part', 'Amount', 'Agreed cost', 'Already paid', 'Customer money', 'Asked by', 'Decision']) {
      await expect(table.getByRole('columnheader', { name, exact: true })).toBeVisible();
    }
    await expect(table).toContainText('Covers this');
    await expect(table).toContainText('Does not cover this yet');
    await expect(table.getByRole('link', { name: 'Supplier invoice' })).toHaveCount(1);
    await expect(table).toContainText('Remarks: Deposit to hold two rooms (synthetic).');
    await pillsHaveIconAndWord(page);
  });

  test('approve: the done line, focus on it', async ({ page }) => {
    await openReady(page, 'pa-manager');
    const row = page.locator('tr', { hasText: 'SP-2026-900101' });
    await row.getByRole('button', { name: /^Approve/ }).click();
    await expect(row.getByRole('status')).toContainText('Payment approved. Accounts pays the supplier and records it.');
  });

  test('return: the dialog asks for a reason (10 to 500 characters) before it goes back', async ({ page }) => {
    await openReady(page, 'pa-manager');
    const row = page.locator('tr', { hasText: 'SP-2026-900102' });
    await row.getByRole('button', { name: /^Return/ }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Return this payment request?' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Return request' }).click();
    await expect(dialog).toContainText('Reason is missing. Write 10 characters or more.');
    await dialog.getByRole('textbox').fill('The cab is not booked yet (synthetic).');
    await dialog.getByRole('button', { name: 'Return request' }).click();
    await expect(row.getByRole('status')).toContainText('Payment request returned with your reason.');
  });

  test('own request: no buttons, the reason in words', async ({ page }) => {
    await openReady(page, 'pa-manager');
    const own = page.locator('tr', { hasText: 'SP-2026-900103' });
    await expect(own).toContainText('Your own request. Another Manager decides.');
    await expect(own.locator('form')).toHaveCount(0);
  });

  test('Issues batch 5 (QU5, contract 5.2): each row says who it waits on, as in the other groups', async ({ page }) => {
    await openReady(page, 'pa-manager');
    await expect(page.locator('tr', { hasText: 'SP-2026-900101' }).locator('[data-slot="waiting-on"]')).toHaveText('Waiting for you');
    await expect(page.locator('tr', { hasText: 'SP-2026-900103' }).locator('[data-slot="waiting-on"]')).toHaveText('Waiting for another Manager');
  });

  test('nothing waiting while approval is On: the empty state names supplier payments', async ({ page }) => {
    await openReady(page, 'pa-manager-empty');
    await expect(page.locator('main')).toContainText('Costs above budget, supplier payments, cancellation charges and changes after confirmation appear here.');
  });
});
