import { expect, type Page, test } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, cspSuite, open, pillsHaveIconAndWord } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Declutter DC4 (dc4-brief.md, "Exact changes on screens"; fixes-accounts.md)
 * on the preview gallery: Packages to approve, the Accounts view of a Deal
 * (Package · Receipts · Documents), the one-step "Record receipt" (checked,
 * and recorded with a failed proof upload), payments reported by Sales, the
 * Customer payments page, and both changeover switches Off. Synthetic props
 * and stand-in actions only (src/app/preview/[state]/dc-accounts-states.tsx):
 * not evidence of a real journey (dc-package-approval.real.e2e.ts and
 * accounts.real.e2e.ts are).
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = [
  'dc-accounts-queue',
  'dc-accounts-queue-all',
  'dc-accounts-queue-receipts',
  'dc-accounts-queue-switch-off',
  'dc-accounts-package',
  'dc-accounts-package-billing-missing',
  'dc-accounts-package-approved',
  'dc-accounts-package-returned',
  'dc-accounts-switches-off',
  'dc-accounts-switches-off--receipts',
  'dc-accounts-receipts',
  'dc-accounts-receipts--documents',
  'dc-accounts-record-open',
  'dc-accounts-empty',
  'dc-accounts-empty--documents',
  'dc-accounts-customer-payments',
  'dc-accounts-customer-payments-empty',
];

accessibilitySuite('DC4 Accounts: accessibility at 1440, 390 and 200 % zoom', STATES);
cspSuite('DC4 Accounts: production style policy', STATES);

const tabs = (page: Page) => page.getByRole('navigation', { name: 'Accounts deal sections' });
const next = (page: Page) => page.locator('[data-slot="next-step"]');
const pkgRegion = (page: Page) => page.getByRole('region', { name: 'Package', exact: true });
const billingRegion = (page: Page) => page.getByRole('region', { name: 'Billing details', exact: true });
const claimsRegion = (page: Page) => page.getByRole('region', { name: 'Payments reported by Sales' });

test.describe('DC4 Packages to approve', () => {
  test('title, one line, the five columns and the hotels each approval covers', async ({ page }) => {
    await open(page, 'dc-accounts-queue');
    const main = page.getByRole('main');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Packages to approve');
    await expect(main).toContainText('Approve each package once. That gives the go-ahead for all its hotels.');
    const table = main.getByRole('table');
    await expect(table.getByRole('columnheader')).toHaveText(['Deal', 'Hotels', 'Customer money in', 'Status', 'Next step']);
    const row = table.getByRole('row').filter({ hasText: 'SYN-DEL-001' });
    await expect(row.getByRole('cell').nth(1)).toHaveText('2');
    await expect(row).toContainText('Waiting for approval');
    await expect(row).toContainText('Approve or return the package');
    await expect(row.getByRole('link', { name: 'Open package SYN-DEL-001' })).toHaveAttribute('href', /\?tab=package$/);
    // Issues batch 5 (QU5): the search finds part of a reference.
    await expect(main.getByRole('searchbox', { name: 'Find a deal by its reference' })).toHaveAttribute('placeholder', 'Deal reference, for example 12345');
    for (const gone of ['Receipts to verify', 'second Accounts person', 'Why are the amounts separate?']) await expect(main, gone).not.toContainText(gone);
    await pillsHaveIconAndWord(page);
  });

  test('every status in the list; the receipt filter stays reachable by its address', async ({ page }) => {
    await open(page, 'dc-accounts-queue-all');
    const table = page.getByRole('main').getByRole('table');
    for (const word of ['Waiting for approval', 'Returned to Sales', 'Approved', 'No package submitted yet']) await expect(table, word).toContainText(word);
    await expect(table.getByRole('link', { name: 'Open receipts SYN-AMD-005' })).toHaveAttribute('href', /\?tab=receipts$/);
    await open(page, 'dc-accounts-queue-receipts');
    const chips = page.getByRole('navigation', { name: 'Package filters' });
    await expect(chips.getByRole('link', { name: /^Receipts not checked/ })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('main').getByRole('table').getByRole('link', { name: 'Verify SYN-DEL-004' })).toHaveAttribute('href', /\?tab=receipts$/);
  });

  test('package_single_approval Off: the line drops the hotels promise and the Hotels column shows a dash', async ({ page }) => {
    await open(page, 'dc-accounts-queue-switch-off');
    const main = page.getByRole('main');
    await expect(main).toContainText('Approve each package once.');
    await expect(main).not.toContainText('go-ahead for all its hotels');
    const row = main.getByRole('table').getByRole('row').filter({ hasText: 'SYN-DEL-001' });
    await expect(row.getByRole('cell').nth(1)).toHaveText('—');
  });
});

test.describe('DC4 Accounts view of a Deal: Package', () => {
  test('three tabs; billing details first while not checked; the services sold one per line', async ({ page }) => {
    await open(page, 'dc-accounts-package');
    await expect(tabs(page).getByRole('link')).toHaveText([/^Package$/, /^Receipts/, /^Documents$/]);
    await expect(tabs(page).getByRole('link', { name: 'Package', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(next(page)).toContainText('Next: approve or return the package');
    // Billing details come before the package while they are not checked.
    const headings = page.locator('[data-slot="accounts-deal-tab"] h2');
    await expect(headings.first()).toHaveText('Billing details');
    await expect(billingRegion(page)).toContainText('Billing not checked yet');
    // No separate check of the billing details (owner answer 5) and no readiness checklist.
    await expect(page.getByRole('button', { name: /Mark as checked|Check billing details/ })).toHaveCount(0);
    const pkg = pkgRegion(page);
    for (const line of ['1. Hotel', '2. Hotel', '3. Flight']) await expect(pkg.getByRole('listitem').filter({ hasText: line }), line).toHaveCount(1);
    await expect(pkg).toContainText('Instalments are a plan, not money received.');
  });

  test('"Approve package" asks first and says what it covers; Escape returns focus', async ({ page }) => {
    await open(page, 'dc-accounts-package');
    await waitForHydration(page);
    const trigger = pkgRegion(page).getByRole('button', { name: 'Approve package' });
    await expect(trigger).toHaveAccessibleDescription('Covers every hotel in the package.');
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Approve package version 2?' });
    await expect(dialog).toContainText('Covers every hotel in the package. Marks the billing details as checked.');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(dialog.getByRole('button', { name: 'Yes, approve package' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('"Return package": one reason box; a refusal marks it and keeps the typed text', async ({ page }) => {
    await open(page, 'dc-accounts-package');
    await waitForHydration(page);
    await pkgRegion(page).getByText('Return package', { exact: true }).first().click();
    const form = page.getByRole('form', { name: 'Return package' });
    await expect(form.getByRole('textbox')).toHaveCount(1);
    const reason = form.getByLabel('Reason');
    await expect(reason).toHaveAccessibleDescription(/Sales sees it in Book now\. Say what to fix \(10 to 500 characters\)\./);
    await reason.fill('Too short');
    await form.getByRole('button', { name: 'Return package' }).click();
    await expect(form.getByRole('alert')).toContainText('Check the highlighted fields.');
    await expect(form.getByLabel('Reason')).toHaveValue('Too short');
    await expect(form.getByLabel('Reason')).toHaveAttribute('aria-invalid', 'true');
  });

  test('billing details missing: approval refused with the plain reason; Next says to add them', async ({ page }) => {
    await open(page, 'dc-accounts-package-billing-missing');
    const approve = pkgRegion(page).getByRole('button', { name: 'Approve package' });
    await expect(approve).toHaveAttribute('aria-disabled', 'true');
    await expect(approve).toHaveAccessibleDescription('This Deal has no billing details yet. Ask Sales to add the Bill To details, then approve the package.');
    await expect(next(page)).toContainText('Next: add the billing details, then approve the package');
    await expect(next(page).getByRole('button', { name: 'Add billing details' }).or(next(page).getByRole('link', { name: 'Add billing details' }))).toHaveCount(1);
    await expect(billingRegion(page)).toContainText('No billing details yet.');
    await expect(page.getByRole('main').getByText('Billing not entered yet').first()).toBeVisible();
  });

  test('approved: the go-ahead for every hotel and billing checked; no approve button', async ({ page }) => {
    await open(page, 'dc-accounts-package-approved');
    await expect(pkgRegion(page)).toContainText('Approved. Purchase has the go-ahead for every hotel in it.');
    await expect(pkgRegion(page).getByRole('button', { name: 'Approve package' })).toHaveCount(0);
    await expect(billingRegion(page)).toContainText('Billing checked');
    await expect(next(page)).toContainText('Next: nothing waiting.');
  });

  test('returned: the reason shows and Sales acts next', async ({ page }) => {
    await open(page, 'dc-accounts-package-returned');
    await expect(pkgRegion(page)).toContainText('Return reason:');
    await expect(pkgRegion(page)).toContainText('The second hotel’s dates do not match the itinerary.');
    await expect(next(page)).toContainText('Next: Sales fixes the package and sends it again.');
  });

  test('old addresses open a sensible tab', async ({ page }) => {
    for (const [old, tab] of [
      ['review', 'package'],
      ['money', 'receipts'],
      ['dues', 'receipts'],
      ['refunds', 'receipts'],
    ] as const) {
      await open(page, `dc-accounts-package--${old}`);
      await expect(page.locator('[data-slot="accounts-deal-tab"]'), old).toHaveAttribute('data-tab', tab);
    }
  });
});

test.describe('DC4 Accounts view of a Deal: Receipts', () => {
  test('one money figure, the receipt words, and the payments reported by Sales', async ({ page }) => {
    await open(page, 'dc-accounts-receipts');
    await expect(tabs(page).getByRole('link', { name: /^Receipts/ })).toHaveAttribute('aria-current', 'page');
    const money = page.getByRole('region', { name: 'Money for this deal' });
    await expect(money).toContainText('Customer money received');
    await expect(money).toContainText('Cheques waiting for the bank');
    await expect(money).not.toContainText('Recorded, not checked yet');
    const receipts = page.getByRole('region', { name: 'Receipts', exact: true });
    await expect(receipts).toContainText('Record each payment once the money has arrived.');
    for (const word of ['Received', 'Cheque waiting for the bank']) await expect(receipts, word).toContainText(word);
    const claims = claimsRegion(page);
    await expect(claims).toContainText('To check: ₹30,000.00');
    await expect(claims).toContainText('To check');
    await expect(claims).toContainText('Checked');
    await expect(claims.getByRole('button', { name: 'Record receipt' })).toHaveCount(1);
    // Nothing waits: "Record receipt" at the top is the one primary action.
    await expect(next(page)).toContainText('Next: nothing waiting.');
    await expect(page.locator('[data-slot="accounts-deal-primary"]').getByRole('button', { name: 'Record receipt' })).toHaveClass(/\bbg-brand-strong\b/);
    await pillsHaveIconAndWord(page);
  });

  test('"Record receipt" saves, uploads the proof and checks in one action; no Account payee tick', async ({ page }) => {
    await open(page, 'dc-accounts-record-open');
    await waitForHydration(page);
    const dialog = page.getByRole('dialog', { name: 'Record receipt' });
    const form = dialog.getByRole('form', { name: 'Record receipt' });
    await expect(form.getByLabel('Payment proof')).toHaveAttribute('type', 'file');
    await expect(form.getByLabel('Payment proof')).toHaveAttribute('required', '');
    await expect(form).not.toContainText('Another Accounts person must check it');
    await form.getByRole('radio', { name: /Cheque/ }).check();
    await expect(form.getByLabel('Cheque image')).toHaveAttribute('type', 'file');
    await expect(form.getByLabel(/Account payee/)).toHaveCount(0);
    await expect(form).toContainText('It counts as money when the bank clears the cheque.');
    await form.getByRole('radio', { name: /Bank transfer/ }).check();
    await form.getByRole('button', { name: 'Record receipt' }).click();
    await expect(dialog.getByRole('status').filter({ hasText: 'recorded and checked' })).toContainText('Receipt R-2026-27-000009 recorded and checked. It counts as customer money.');
  });

  test('a failed proof upload says the receipt is recorded, not checked yet, and where to finish', async ({ page }) => {
    await open(page, 'dc-accounts-record-upload-failed');
    await waitForHydration(page);
    const dialog = page.getByRole('dialog', { name: 'Record receipt' });
    await dialog.getByLabel('Payer name').fill('Synthetic Payer Q');
    await dialog.getByRole('form', { name: 'Record receipt' }).getByRole('button', { name: 'Record receipt' }).click();
    const notice = dialog.getByRole('status').filter({ hasText: 'Recorded, not checked yet' });
    await expect(notice).toContainText('Upload the proof on the receipt, then press Verify.');
  });

  test('nothing recorded and nothing reported: plain empty state, no reported-payments section', async ({ page }) => {
    await open(page, 'dc-accounts-empty');
    await expect(page.getByRole('heading', { name: 'No receipts yet' })).toBeVisible();
    await expect(page.getByRole('main')).toContainText('Record one when the customer’s money arrives.');
    await expect(claimsRegion(page)).toHaveCount(0);
  });
});

test.describe('DC4 Accounts view of a Deal: Documents', () => {
  test('ID proofs and receipt proof files, each once, with the short private note', async ({ page }) => {
    await open(page, 'dc-accounts-receipts--documents');
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Traveller ID proofs' })).toBeVisible();
    await expect(main).toContainText('Private. Every view is recorded. Do not copy or forward.');
    await expect(page.getByRole('region', { name: 'Receipt proof files' })).toContainText('Only Accounts can open them, and every opening is recorded.');
  });

  test('nothing submitted and no files: one empty state', async ({ page }) => {
    await open(page, 'dc-accounts-empty--documents');
    await expect(page.getByRole('heading', { name: 'No documents yet' })).toBeVisible();
    await expect(page.getByRole('main')).toContainText('Documents appear here once Sales submits the package.');
  });
});

test.describe('DC4 switches Off: the new action is disabled with one plain line', () => {
  test('package_single_approval Off: "Approve package" disabled with "Not switched on yet."', async ({ page }) => {
    await open(page, 'dc-accounts-switches-off');
    const approve = pkgRegion(page).getByRole('button', { name: 'Approve package' });
    await expect(approve).toHaveAttribute('aria-disabled', 'true');
    await expect(approve).toHaveAccessibleDescription('Not switched on yet.');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('receipt_one_person Off: "Record receipt" at the top and on a reported payment disabled with "Not switched on yet."', async ({ page }) => {
    await open(page, 'dc-accounts-switches-off--receipts');
    const top = page.locator('[data-slot="accounts-deal-primary"]').getByRole('button', { name: 'Record receipt' });
    await expect(top).toHaveAttribute('aria-disabled', 'true');
    await expect(top).toHaveAccessibleDescription('Not switched on yet.');
    const onClaim = claimsRegion(page).getByRole('button', { name: 'Record receipt' }).first();
    await expect(onClaim).toHaveAttribute('aria-disabled', 'true');
    await expect(onClaim).toHaveAccessibleDescription('Not switched on yet.');
  });
});

test.describe('DC4 Customer payments', () => {
  test('own page: filters, the seven columns, a Check button, and the receipts left unchecked', async ({ page }) => {
    await open(page, 'dc-accounts-customer-payments');
    const main = page.getByRole('main');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Customer payments');
    await expect(main).toContainText('Payments Sales reported, for you to check.');
    const filters = page.getByRole('navigation', { name: 'Customer payment filters' });
    await expect(filters.getByRole('link')).toHaveText([/^To check/, /^Checked/, /^Money not found/, /^All/]);
    await expect(filters.getByRole('link', { name: /^To check/ })).toHaveAttribute('aria-current', 'page');
    const table = main.getByRole('table');
    // QU5: a "Waiting on" column between Next step and Reported by.
    await expect(table.getByRole('columnheader')).toHaveText(['Payment', 'Paid on', 'Amount', 'Status', 'Next step', 'Waiting on', 'Reported by']);
    await expect(table.getByRole('link', { name: 'Check the payment on SYN-DEL-001' })).toHaveAttribute('href', /\/app\/accounts\/deals\/.+\?tab=receipts#claim-cl1$/);
    await expect(table).toContainText('To check');
    const unchecked = page.getByRole('region', { name: 'Receipts left unchecked' });
    await expect(unchecked).toContainText('Recorded, not checked yet. They count as money once someone presses Verify.');
    await expect(unchecked.getByRole('link', { name: 'Verify the receipts of SYN-DEL-004' })).toHaveAttribute('href', /\?tab=receipts$/);
  });

  test('nothing to check: plain empty state and no unchecked list', async ({ page }) => {
    await open(page, 'dc-accounts-customer-payments-empty');
    await expect(page.getByRole('heading', { name: 'Nothing to check' })).toBeVisible();
    await expect(page.getByRole('main')).toContainText('A payment appears here when Sales reports one.');
    await expect(page.getByRole('region', { name: 'Receipts left unchecked' })).toHaveCount(0);
  });
});
