import { expect, test } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, cspSuite, open } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Declutter DC6 (brief dc6-brief.md, 3 December 2026): Settings and the bell
 * after the declutter, on the preview gallery. Money rules without deposit
 * days, daily count, disclaimer or company accounts link; the three
 * change-over switches on Features with their true state and a required
 * reason; the area list (Accounts back since issues batch 6); the one-line Overview; bills on
 * Company and branches; the bell's new and reworded notices, and older notices
 * of closed areas shown without "Open". Synthetic props and stand-in actions
 * only: not evidence of a real journey.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = [
  'dc-settings-money-rules',
  'dc-settings-money-rules-edit',
  'dc-settings-money-rules-read-only',
  'dc-settings-features',
  'dc-settings-features-dc-unknown',
  'dc-settings-features-dc-dialog',
  'dc-bell-notices',
  'dc-bell-history',
];

accessibilitySuite('Declutter Settings and bell: accessibility', STATES);
cspSuite('Declutter Settings and bell: production style policy', STATES);

// Issues batch 6 (contract section 9): Settings › Accounts (with the Bills block) is open again.
const AREAS = ['Overview', 'People and access', 'Company and branches', 'Money rules', 'Accounts', 'Bitrix connection', 'Features', 'Customer messages', 'Imports', 'System health'];
const DC_ROWS = [
  ['package_single_approval', 'One approval per package'],
  ['payments_tracking', 'Payments made tracking'],
  ['receipt_one_person', 'One-person payment check'],
  // Issues batch 3 (contract 8.7).
  ['supplier_payment_approval', 'Supplier payment approval'],
] as const;

test.describe('Settings frame', () => {
  test('the area list has Accounts again (issues batch 6); the Overview says one line', async ({ page }) => {
    await open(page, 'settings-overview');
    const areas = page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link');
    await expect(areas).toHaveText(AREAS);
    await expect(page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Accounts', exact: true })).toHaveAttribute('href', '/app/admin/accounts');
    for (let i = 0; i < AREAS.length; i += 1) {
      if (AREAS[i] !== 'Accounts') await expect(areas.nth(i)).not.toHaveAttribute('href', /\/app\/admin\/accounts|\/app\/accounts\//);
    }
    await expect(page.locator('main')).toContainText('Changes here affect every branch.');
    // Tally mapping stays closed: no link to it anywhere on the Overview.
    await expect(page.locator('main a[href^="/app/admin/accounts/tally-mapping"]')).toHaveCount(0);
  });

  test('Company and branches: bill numbers and title; no quotations or "Not a tax invoice"', async ({ page }) => {
    await open(page, 'settings-company');
    const main = page.locator('main');
    await expect(main).toContainText('Bill numbers');
    await expect(main).toContainText('Deal number, service and count, for example 10101-PKG-INV-1');
    await expect(main).toContainText('Bill title');
    await expect(main).toContainText('Bills are titled Invoice.');
    await expect(main).not.toContainText(/quotation|itinerar|Not a tax invoice/i);
  });
});

test.describe('Money rules', () => {
  test('the receipt limit in force; no deposit days, daily count, disclaimer or company accounts link', async ({ page }) => {
    await open(page, 'dc-settings-money-rules');
    await expect(page.getByRole('heading', { level: 2, name: 'Money rules' })).toBeVisible();
    const current = page.locator('[data-slot="money-rules-current"]');
    await expect(current).toContainText('Largest single receipt');
    await expect(current).toContainText('₹1,00,00,000');
    await expect(current).toContainText('Cash per payer per day');
    await expect(current).toContainText('Cash per trip');
    const main = page.locator('main');
    for (const gone of ['Days to deposit cash', 'Daily cash count', 'daily count', 'deposit within', 'Receipt numbers are internal', 'Company accounts']) {
      await expect(main, gone).not.toContainText(gone);
    }
    await expect(main.locator('a[href^="/app/accounts/destinations"]')).toHaveCount(0);
    await expect(main.getByRole('button', { name: 'Change the policy' })).toBeVisible();
  });

  test('the change dialog asks for the three limits, the date and a reason; deposit days and the daily count go unchanged as hidden fields', async ({ page }) => {
    await open(page, 'dc-settings-money-rules-edit');
    await waitForHydration(page);
    const dialog = page.getByRole('dialog', { name: 'Change the policy' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Largest single receipt (₹)')).toBeVisible();
    await expect(dialog.getByLabel('Cash per payer per day (₹)')).toBeVisible();
    await expect(dialog.getByLabel('Cash per trip (₹)')).toBeVisible();
    await expect(dialog.getByLabel('Reason for the change')).toHaveAttribute('aria-invalid', 'true');
    await expect(dialog).not.toContainText('Days to deposit cash');
    await expect(dialog).not.toContainText('Daily cash count');
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);
    await expect(dialog.locator('input[type="hidden"][name="cashDepositDays"]')).toHaveValue('2');
    await expect(dialog.locator('input[type="hidden"][name="reconciliationRequired"]')).toHaveValue('true');
  });

  test('read only: no Change, the reason who may change it', async ({ page }) => {
    await open(page, 'dc-settings-money-rules-read-only');
    await expect(page.locator('main').getByRole('button', { name: 'Change the policy' })).toHaveCount(0);
    await expect(page.locator('main')).toContainText('You can read this policy but not change it.');
  });
});

test.describe('Features: the three change-over switches', () => {
  test('one row each with its plain name and one line; the true state in words; no Referral drafts', async ({ page }) => {
    await open(page, 'dc-settings-features');
    await expect(page.locator('#feature-switches')).not.toContainText('Referral drafts');
    for (const [key, title] of DC_ROWS) {
      const row = page.locator(`[data-slot="setting-row"][data-key="${key}"]`);
      await expect(row, key).toHaveCount(1);
      await expect(row, key).toContainText(title);
      await expect(row.getByRole('button', { name: `Change ${title}` }), key).toBeEnabled();
    }
    await expect(page.locator('[data-slot="setting-row"][data-key="package_single_approval"]')).toContainText('State: On');
    await expect(page.locator('[data-slot="setting-row"][data-key="payments_tracking"]')).toContainText('State: Off');
    await expect(page.locator('[data-slot="setting-row"][data-key="receipt_one_person"]')).toContainText('State: Off');
    await expect(page.locator('[data-slot="setting-row"][data-key="package_single_approval"]')).toContainText('Accounts approves each package once');
  });

  test('a row that could not be read says Not known, never Off, and cannot be changed', async ({ page }) => {
    await open(page, 'dc-settings-features-dc-unknown');
    for (const [key] of DC_ROWS) {
      const row = page.locator(`[data-slot="setting-row"][data-key="${key}"]`);
      await expect(row, key).toContainText('State: Not known');
      await expect(row, key).not.toContainText('State: Off');
      await expect(row.getByRole('button', { name: 'Change', exact: true }), key).toBeDisabled();
    }
  });

  test('the change dialog needs a reason: an empty reason is stopped and marked', async ({ page }) => {
    await open(page, 'dc-settings-features-dc-dialog');
    await waitForHydration(page);
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('One-person payment check');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    const reason = dialog.getByLabel('Why are you changing it?');
    await expect(reason).toHaveAccessibleDescription(/10 to 500 characters/);
    await expect(reason).not.toHaveAccessibleDescription(/Leave it empty/);
    await dialog.locator('button[type="submit"]').click();
    await expect(reason).toHaveAttribute('aria-invalid', 'true');
    await expect(dialog).toBeVisible();
  });
});

test.describe('Bell', () => {
  test('new and reworded notices; closed-area notices keep their text without Open', async ({ page }) => {
    await open(page, 'dc-bell-notices');
    await waitForHydration(page);
    const panel = page.getByRole('dialog', { name: 'Notices' });
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('Accounts returned package SYN-JOD-215');
    await expect(panel).toContainText('Accounts approved package SYN-JOD-213');
    await expect(panel).toContainText('Package approved. You may book all 3 hotels.');
    await expect(panel.getByRole('link', { name: /^Open\W+Package approved\. You may book all 3 hotels\.$/ })).toHaveAttribute('href', /^\/app\/purchase\/[0-9a-f-]+$/);
    await expect(panel.getByRole('link', { name: /^Open\W+Accounts returned package SYN-JOD-215$/ })).toHaveAttribute('href', /^\/app\/deals\//);
    // Older notices of closed areas: the text stays, there is no Open link and no link to a closed page.
    // Issues batch 3 (contract 7.4): Supplier payments is no longer a closed area; its notice opens the Accounts page
    // (the page itself answers not found while the switch is Off and nothing waits).
    await expect(panel).toContainText('Payment request SP-2026-000043 approved. Pay the supplier, then record it.');
    await expect(panel).toContainText('Go-ahead on SYN-JOD-211 approved');
    await expect(panel.getByRole('link', { name: /^Open\W+Payment request SP-2026-000043/ })).toHaveAttribute('href', '/app/accounts/supplier-payments');
    await expect(panel.getByRole('link', { name: /^Open\W+Go-ahead on SYN-JOD-211/ })).toHaveCount(0);
    await expect(panel.locator('a[href^="/app/accounts/"]:not([href="/app/accounts/supplier-payments"])')).toHaveCount(0);
  });

  test('history keeps every notice, closed areas included, without links', async ({ page }) => {
    await open(page, 'dc-bell-history');
    await waitForHydration(page);
    const panel = page.getByRole('dialog', { name: 'Notice history' });
    await expect(panel).toBeVisible();
    for (const text of [
      'Accounts returned package SYN-JOD-215',
      'Package approved. You may book all 3 hotels.',
      'Accounts approved package SYN-JOD-213',
      'Payment request SP-2026-000043 approved. Pay the supplier, then record it.',
      'Go-ahead on SYN-JOD-211 approved',
    ]) {
      await expect(panel, text).toContainText(text);
    }
    await expect(panel.locator('a[href^="/app/accounts/"]:not([href="/app/accounts/supplier-payments"])')).toHaveCount(0);
  });
});
