import { expect, test } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, cspSuite, open, pillsHaveIconAndWord } from './b11-helpers';

/**
 * Direction A Batch 4, Accounts (R7) through the design preview states
 * (synthetic view models, stand-in actions that save nothing): the queue
 * filters (R4: chips of one toolbar with the one search), the Accounts deal
 * page tabs, the approve confirmation, billing saved after an approval, and
 * Purchase being refused. Declutter DC4: the queue is "Packages to approve"
 * and the deal page has three tabs (Package · Receipts · Documents; the old
 * Review address opens Package, Money opens Receipts). Visual and
 * interaction evidence only; the real journey is accounts.real.e2e.ts on a
 * local real stack.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const DEAL_TABS = ['package', 'receipts', 'documents', 'money'] as const;

const STATES = [
  'b4-accounts-to-check',
  'b4-accounts-to-check-receipts',
  'b4-accounts-to-check-returned',
  'b4-accounts-to-check-receipts-empty',
  'b4-accounts-purchase-refused',
  'b4-accounts-deal-billing-after-approval',
  'b4-accounts-deal-nothing-waiting',
  'b4-accounts-deal-documents',
  ...DEAL_TABS.map((t) => `finance-deal-detail--${t}`),
  ...DEAL_TABS.map((t) => `b4-accounts-deal-nothing-waiting--${t}`),
  'finance-deal-blocked--package',
  'finance-deal-no-booking--package',
];

accessibilitySuite('Batch 4 Accounts: accessibility at 1440, 390 and 200 % zoom', STATES);
cspSuite('Batch 4 Accounts: production style policy', STATES);

test.describe('Packages to approve (DA-274, R4, declutter DC4)', () => {
  test('filters are chips (links), the open one is marked and alone carries its count; waiting is the bare address', async ({ page }) => {
    await open(page, 'b4-accounts-to-check');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Packages to approve');
    await expect(page.getByRole('main')).toContainText('Approve each package once. That gives the go-ahead for all its hotels.');
    const chips = page.getByRole('navigation', { name: 'Package filters' });
    const waiting = chips.getByRole('link', { name: /^Waiting for approval/ });
    await expect(waiting).toHaveAttribute('aria-current', 'page');
    await expect(waiting).toHaveAttribute('href', '/app/accounts');
    await expect(waiting).toContainText('3');
    await expect(chips.getByRole('link', { name: 'Returned to Sales', exact: true })).toHaveAttribute('href', '/app/accounts?filter=returned');
    await expect(chips.getByRole('link', { name: 'All', exact: true })).toHaveAttribute('href', '/app/accounts?filter=all');
    // No receipt chip and no second-person wording: receipts are checked on Customer payments.
    await expect(chips.getByRole('link')).toHaveCount(3);
    await expect(page.getByRole('main')).not.toContainText('Receipts to verify');
    await expect(page.getByRole('main')).not.toContainText('second Accounts person');
    await expect(page.getByRole('table')).toContainText('3 deals · Waiting for approval');
    await expect(page.getByRole('main')).not.toContainText('Why are the amounts separate?');
    await pillsHaveIconAndWord(page);
  });

  test('the search, chips and row buttons are reachable by keyboard in order', async ({ page }) => {
    await open(page, 'b4-accounts-to-check');
    const search = page.getByRole('searchbox', { name: 'Find a deal by its exact reference' });
    await search.focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('search', { name: 'Find a deal' }).getByRole('button', { name: 'Search' })).toBeFocused();
    const chips = page.getByRole('navigation', { name: 'Package filters' });
    await page.keyboard.press('Tab');
    await expect(chips.getByRole('link', { name: /^Waiting for approval/ })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(chips.getByRole('link', { name: 'Returned to Sales', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(chips.getByRole('link', { name: 'All', exact: true })).toBeFocused();
  });

  test('an address-only filter shows as the open chip; empty filters say why', async ({ page }) => {
    await open(page, 'b4-accounts-to-check-returned');
    const chips = page.getByRole('navigation', { name: 'Package filters' });
    await expect(chips.getByRole('link', { name: /^Returned to Sales/ })).toHaveAttribute('aria-current', 'page');
    await expect(chips.locator('[aria-current="page"]')).toHaveCount(1);
    await expect(page.getByRole('heading', { name: 'No packages returned to Sales' })).toBeVisible();
    await open(page, 'b4-accounts-to-check-receipts');
    await expect(page.getByRole('navigation', { name: 'Package filters' }).getByRole('link', { name: /^Receipts not checked/ })).toHaveAttribute('aria-current', 'page');
    await open(page, 'b4-accounts-to-check-receipts-empty');
    await expect(page.getByRole('heading', { name: 'No receipts left unchecked' })).toBeVisible();
  });
});

test.describe('Accounts deal page tabs (DA-15, DA-275, R4, declutter DC4)', () => {
  test('three tab links, the open one marked; only the open tab is on the page', async ({ page }) => {
    await open(page, 'finance-deal-detail--package');
    const tabs = page.getByRole('navigation', { name: 'Accounts deal sections' });
    await expect(tabs.getByRole('link')).toHaveText([/^Package$/, /^Receipts/, /^Documents$/]);
    await expect(tabs.getByRole('link', { name: 'Package', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('region', { name: 'Package', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Billing details', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Receipts', exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Money for this deal' })).toHaveCount(0);
    await open(page, 'finance-deal-detail--receipts');
    await expect(page.getByRole('region', { name: 'Money for this deal' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Receipts', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Package', exact: true })).toHaveCount(0);
  });

  test('the old Money address opens Receipts', async ({ page }) => {
    await open(page, 'finance-deal-detail--money');
    const tabs = page.getByRole('navigation', { name: 'Accounts deal sections' });
    await expect(tabs.getByRole('link', { name: /^Receipts/ })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('region', { name: 'Money for this deal' })).toBeVisible();
  });

  test('without a tab the page opens on the next action; the header Next has the one primary', async ({ page }) => {
    // The fixture has a receipt this person can verify.
    await open(page, 'finance-deal-detail');
    const tabs = page.getByRole('navigation', { name: 'Accounts deal sections' });
    await expect(tabs.getByRole('link', { name: /^Receipts/ })).toHaveAttribute('aria-current', 'page');
    const next = page.locator('[data-slot="next-step"]');
    await expect(next).toContainText('Next: verify receipt R-2026-27-000001 (₹25,000.00, Bank transfer)');
    // "Record receipt" stays at the top, as a secondary button while something else waits.
    await expect(page.locator('[data-slot="accounts-deal-primary"]').getByRole('button', { name: 'Record receipt' })).not.toHaveClass(/\bbg-brand-strong\b/);
    // From another tab, the one primary leads to the Receipts tab.
    await open(page, 'finance-deal-detail--package');
    await expect(page.locator('[data-slot="next-step"]').getByRole('link', { name: 'Verify receipt' })).toHaveAttribute('href', '/preview/finance-deal-detail--receipts');
  });

  test('nothing waiting: says so; Record receipt is the one primary', async ({ page }) => {
    await open(page, 'b4-accounts-deal-nothing-waiting--receipts');
    await expect(page.locator('[data-slot="next-step"]')).toContainText('Next: nothing waiting.');
    await expect(page.locator('[data-slot="next-step"]').getByRole('link')).toHaveCount(0);
    await expect(page.locator('[data-slot="accounts-deal-primary"]').getByRole('button', { name: 'Record receipt' })).toHaveClass(/\bbg-brand-strong\b/);
  });

  test('approve asks first: dialog with Cancel focused, Escape returns focus, a refusal stays in the dialog', async ({ page }) => {
    await open(page, 'finance-deal-detail--package');
    const pkg = page.getByRole('region', { name: 'Package', exact: true });
    await expect(pkg.getByRole('form', { name: 'Approve package' })).toBeHidden();
    const trigger = pkg.getByRole('button', { name: 'Approve package' });
    await expect(trigger).toHaveAccessibleDescription('Covers every hotel in the package.');
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Approve package version 2?' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(dialog).toContainText('Covers every hotel in the package. Marks the billing details as checked.');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await trigger.click();
    const form = dialog.getByRole('form', { name: 'Approve package' });
    await expect(form.locator('input[name="expectedRowVersion"]')).toHaveValue('1');
    const before = await form.locator('input[name="requestId"]').inputValue();
    await dialog.getByRole('button', { name: 'Yes, approve package' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Design preview: nothing is saved.');
    await expect(dialog).toBeVisible();
    // A known refusal writes nothing, so a fresh request id is issued.
    await expect(form.locator('input[name="requestId"]')).not.toHaveValue(before);
  });

  test('billing saved after an approval: the package waits again; there is no separate billing check', async ({ page }) => {
    await open(page, 'b4-accounts-deal-billing-after-approval');
    await expect(page.getByRole('navigation', { name: 'Accounts deal sections' }).getByRole('link', { name: 'Package', exact: true })).toHaveAttribute('aria-current', 'page');
    const pkg = page.getByRole('region', { name: 'Package', exact: true });
    await expect(pkg).toContainText('Waiting again since the last decision.');
    await expect(pkg.getByRole('button', { name: 'Approve package' })).toBeVisible();
    const billing = page.getByRole('region', { name: 'Billing details', exact: true });
    await expect(billing).toContainText('Billing not checked yet');
    await expect(billing.getByRole('button', { name: /Check billing|Mark as checked/ })).toHaveCount(0);
    await expect(billing).toContainText('Saving after an approval puts the package back to waiting.');
    await expect(page.locator('[data-slot="next-step"]')).toContainText('Next: approve or return the package');
  });

  test('Documents tab: ID proofs and private receipt proof files through the audited route only', async ({ page }) => {
    await open(page, 'b4-accounts-deal-documents');
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Traveller ID proofs' })).toBeVisible();
    await expect(main).toContainText('Private. Every view is recorded. Do not copy or forward.');
    const proofs = page.getByRole('region', { name: 'Receipt proof files' });
    await expect(proofs).toContainText('Only Accounts can open them, and every opening is recorded.');
    const links = proofs.getByRole('link');
    expect(await links.count()).toBeGreaterThan(0);
    for (const link of await links.all()) await expect(link).toHaveAttribute('href', /^\/app\/accounts\/files\/[0-9a-f-]+$/);
    // Nothing on this tab records, verifies or approves ("Record receipt" sits in the page header, not on the tab).
    await expect(main.locator('[data-slot="accounts-deal-tab"]').getByRole('button', { name: /Approve|Verify|Record/ })).toHaveCount(0);
  });
});

test.describe('Purchase never reaches Accounts (T-B4-11, T-B4-12)', () => {
  test('a Purchase holder gets the refusal, no Accounts menu and no amount', async ({ page }) => {
    await open(page, 'b4-accounts-purchase-refused');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(nav.getByRole('group', { name: 'Accounts' })).toHaveCount(0);
    // Declutter DC0: the first Accounts link is "Packages to approve" (it was "To check").
    await expect(nav.getByRole('link', { name: 'Packages to approve', exact: true })).toHaveCount(0);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'You do not have access to this page' })).toBeVisible();
    await expect(main).toContainText('Purchase never sees selling prices');
    const html = await (await page.request.get('/preview/b4-accounts-purchase-refused')).text();
    for (const word of ['₹', 'Selling total', 'Payment plan', 'Reported payments', 'Payments reported by Sales', 'Available customer funds', 'Customer money received', 'accounts/files']) {
      expect(html.includes(word), word).toBe(false);
    }
  });
});
