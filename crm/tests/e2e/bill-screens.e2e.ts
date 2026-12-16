import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, COMMERCIAL_WORDS, cspSuite, open } from './b11-helpers';

/**
 * Issues batch 6, Bills screens (contract 10.6, 13.4) through the
 * design-preview gallery (src/app/preview/[state]/b6-bills-states.tsx): the
 * Bills list grouped by Deal with the "Ready to release" chip and the
 * completed lines, the bill panel (official invoice block, "Split ticket
 * cost", the discount line), the Pilot check, the Deal bills card and
 * Settings › Bills. Synthetic view models and stand-in actions that read and
 * write nothing: interaction evidence only.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = [
  'b6-bills-list',
  'b6-bills-list-ready',
  'b6-bills-list-ready-empty',
  'b6-bills-list-held',
  'b6-bills-list-search-empty',
  'b6-bills-list-empty',
  'b6-bills-list-error',
  'b6-bills-list-loading',
  'b6-bills-list-manager',
  'b6-bills-list-no-access',
  'b6-bills-panel-not-paired',
  'b6-bills-panel-official-refused',
  'b6-bills-panel-discount',
  'b6-bills-panel-cost-changed',
  'b6-bills-panel-ready',
  'b6-bills-panel-split',
  'b6-bills-panel-official-error',
  'b6-bills-panel-manager',
  'b6-bills-pilot',
  'b6-bills-pilot-empty',
  'b6-bills-pilot-error',
  'b6-bills-pilot-loading',
  'b6-bills-pilot-manager',
  'b6-bills-deal-card',
  'b6-bills-deal-card-waiting',
  'b6-bills-deal-card-sales',
  'b6-bills-deal-card-error',
  'b6-bills-deal-documents',
  'b6-bills-menu-open',
  'b6-bills-settings',
  'b6-bills-settings-refused',
  'b6-bills-settings-unknown',
  'b6-bills-settings-read-only',
];

accessibilitySuite('Bills screens: accessibility', STATES);
cspSuite('Bills screens: production style policy', STATES);

const main = (page: Page) => page.locator('main');
const panel = (page: Page) => page.getByRole('dialog');

test.describe('Bills list', () => {
  test('"Ready to release" chip and the completed lines', async ({ page }) => {
    await open(page, 'b6-bills-list');
    await expect(main(page).getByRole('navigation', { name: 'Quick views' }).getByRole('link', { name: 'Ready to release' })).toBeVisible();
    // Each Deal's bills sit in a fold, closed on the unfiltered list: open every fold, then read the lines.
    for (const summary of await main(page).locator('[data-slot="fold"] > summary').all()) await summary.click();
    await expect(main(page).getByText('Deal completed on 21 Dec').filter({ visible: true }).first()).toBeVisible();
    await expect(main(page).getByText('Waiting for the trip work to finish').filter({ visible: true }).first()).toBeVisible();
  });

  test('the Ready to release view marks its chip current and lists the ready draft', async ({ page }) => {
    await open(page, 'b6-bills-list-ready');
    await expect(main(page).getByRole('navigation', { name: 'Quick views' }).getByRole('link', { name: 'Ready to release' })).toHaveAttribute('aria-current', 'page');
    await expect(main(page).getByText('Release this bill.')).toBeVisible();
  });

  test('the branch Manager reads only: no buttons that change a bill, no drafts', async ({ page }) => {
    await open(page, 'b6-bills-list-manager');
    await expect(main(page).getByText('You can view this. Accounts can change it.')).toBeVisible();
    await expect(main(page).getByRole('navigation', { name: 'Quick views' }).getByRole('link', { name: 'Ready to release' })).toHaveCount(0);
    await expect(main(page).getByText('Draft', { exact: true })).toHaveCount(0);
  });

  test('Purchase gets no Bills and no money words', async ({ page }) => {
    await open(page, 'b6-bills-list-no-access');
    await expect(main(page).getByText('Bills are for Accounts and the branch Manager.')).toBeVisible();
    const text = await main(page).innerText();
    for (const word of COMMERCIAL_WORDS) expect(text, String(word)).not.toMatch(word);
    expect(text).not.toMatch(/₹/);
  });
});

test.describe('Bill panel', () => {
  test('the discount line sits under the total (staff screen)', async ({ page }) => {
    await open(page, 'b6-bills-panel-discount');
    await expect(panel(page).getByText('Includes a discount of ₹2,000')).toBeVisible();
  });

  test('official invoice: a differing total asks why; the refusal names the field', async ({ page }) => {
    await open(page, 'b6-bills-panel-official-refused');
    const p = panel(page);
    await p.locator('#bill-official').fill('SYN/2627/0214');
    await p.getByLabel('Invoice date').fill('2026-12-19');
    await p.getByLabel(/Total on that invoice/).fill('96120');
    await expect(p.getByText('Differs from this bill by ₹120.')).toBeVisible();
    await expect(p.getByLabel(/Why the totals differ/i)).toBeVisible();
    await p.getByLabel(/Why the totals differ/i).fill('The billing tool added a service charge (synthetic).');
    await p.getByRole('button', { name: 'Save invoice number' }).click();
    await expect(p.getByText(/already linked to a bill of another Deal/)).toBeVisible();
  });

  test('Split ticket cost keeps a running left-to-split', async ({ page }) => {
    await open(page, 'b6-bills-panel-split');
    const p = panel(page);
    await expect(p.getByRole('heading', { name: 'Split ticket cost' })).toBeVisible();
    const boxes = p.getByLabel(/^Cost of flight bill/);
    await boxes.nth(0).fill('16000');
    await expect(p.getByText('₹16,000 is left to split.')).toBeVisible();
    await boxes.nth(1).fill('16000');
    await expect(p.getByText('The whole ticket cost is split.')).toBeVisible();
  });

  test('the branch Manager panel has no form and no command', async ({ page }) => {
    await open(page, 'b6-bills-panel-manager');
    const p = panel(page);
    await expect(p.locator('form')).toHaveCount(0);
    await expect(p.getByRole('button', { name: /Save|Mark|Withdraw|Split/ })).toHaveCount(0);
  });
});

test.describe('Pilot check, Deal bills card, Settings', () => {
  test('Pilot check hides zero tiles and offers the CSV', async ({ page }) => {
    await open(page, 'b6-bills-pilot');
    await expect(main(page).getByText('Paired or marked')).toBeVisible();
    await expect(main(page).getByText('No official invoice', { exact: true })).toHaveCount(0);
    const csv = main(page).getByRole('link', { name: 'Download CSV' });
    await expect(csv).toHaveAttribute('href', /\/app\/accounts\/documents\/pilot\/export\?branch=[0-9a-f-]{36}&month=2026-12$/);
  });

  test('Deal bills card: completed line, payment plan, waiting Deal', async ({ page }) => {
    await open(page, 'b6-bills-deal-card');
    await expect(main(page).getByText('Deal completed on 21 Dec').first()).toBeVisible();
    await expect(main(page).getByText('Money received on this Deal')).toBeVisible();
    await expect(main(page).getByText(/Balance · due/)).toBeVisible();
    await open(page, 'b6-bills-deal-card-waiting');
    await expect(main(page).getByText('Waiting for the trip work to finish').first()).toBeVisible();
  });

  test('review minor 17: the ready bill links straight to the Customer documents card, which has "Release"', async ({ page }) => {
    await open(page, 'b6-bills-panel-ready');
    const link = panel(page).getByRole('link', { name: 'Open Customer documents' });
    await expect(link).toHaveAttribute('href', /\/app\/accounts\/deals\/[0-9a-f-]{36}\?tab=documents#customer-documents$/);
    await expect(panel(page).getByText('then press “Release”')).toBeVisible();
    await open(page, 'b6-bills-deal-documents');
    const card = main(page).locator('#customer-documents');
    await expect(card.getByRole('heading', { name: 'Customer documents' })).toBeVisible();
    await expect(card.getByRole('button', { name: /^Release/ }).first()).toBeVisible();
  });

  test('review minor 22: the menu lists "Bills" only while the Bills area is open (canSeeBills)', async ({ page }) => {
    const billsLink = (p: Page) => p.getByRole('navigation', { name: 'Main' }).locator('a[href="/app/accounts/documents"]');
    await open(page, 'b6-bills-deal-card');
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await expect(billsLink(page)).toHaveCount(0);
    await open(page, 'b6-bills-menu-open');
    await expect(billsLink(page)).toHaveCount(1);
    await expect(billsLink(page)).toHaveText(/Bills/);
  });

  test('Sales sees no discount line on the Deal bills card', async ({ page }) => {
    await open(page, 'b6-bills-deal-card-sales');
    await expect(main(page).getByText(/Includes a discount/)).toHaveCount(0);
  });

  test('Settings › Bills: switches in words, "Not known" never reads Off', async ({ page }) => {
    await open(page, 'b6-bills-settings-unknown');
    await expect(main(page).getByText('Not known').first()).toBeVisible();
    await expect(main(page).getByText('Off', { exact: true })).toHaveCount(0);
    await open(page, 'b6-bills-settings');
    await expect(main(page).getByRole('button', { name: 'Save pilot branches' })).toBeVisible();
  });
});
