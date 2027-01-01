import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, noHorizontalScroll, open } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Issues batch 5 (QU5, contract-batch5-queues.md 5.2 to 5.4), gallery part:
 * the qu5- preview states (src/app/preview/[state]/qu5-approvals-states.tsx,
 * synthetic props and stand-in actions) on the mock `next dev` server.
 *
 *   - Approvals: two tabs (To approve with the waiting count, Decided), one
 *     Deal reference search that keeps the tab, "Waiting on" words on each
 *     To approve row, the Decided table (read only, words not colour, stacked
 *     on a phone), the truncated line, the empty, no-match and failed states.
 *   - Packages to approve: the search finds part of a reference, several
 *     results, "more than 10", too short and none.
 *   - Customer payments: the search form keeps the filter, the "Waiting on"
 *     column, the search caption and the no-match state.
 *   - axe at 1440 and 390, one h1, no sideways scroll at 390 and 200 % zoom.
 *
 * The database side (who may read, branch scope, the 30-day window, the
 * audit row of the Accounts search) is tests/db/qu5-*.test.ts.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = [
  'qu5-approvals-search',
  'qu5-approvals-search-none',
  'qu5-approvals-decided',
  'qu5-approvals-decided-truncated',
  'qu5-approvals-decided-search',
  'qu5-approvals-decided-search-none',
  'qu5-approvals-decided-empty',
  'qu5-approvals-decided-error',
  'qu5-accounts-search',
  'qu5-accounts-search-short',
  'qu5-accounts-search-none',
  'qu5-claims-search',
  'qu5-claims-search-none',
];

async function openReady(page: Page, state: string) {
  await open(page, state);
  await waitForHydration(page);
}

accessibilitySuite('QU5 Approvals and Accounts search: accessibility', STATES);

test.describe('QU5 Approvals: tabs and search', () => {
  test('two tabs; To approve shows the waiting count and is current; the search keeps its text', async ({ page }) => {
    await openReady(page, 'qu5-approvals-search');
    const main = page.locator('main');
    await expect(main).toContainText('Requests that need your decision, and what was decided in the last 30 days.');
    const tabs = main.getByRole('navigation', { name: 'Approvals views' });
    await expect(tabs.getByRole('link')).toHaveText([/^To approve\s*3$/, /^Decided$/]);
    await expect(tabs.getByRole('link', { name: /^To approve/ })).toHaveAttribute('aria-current', 'page');
    // The tab links keep the search.
    await expect(tabs.getByRole('link', { name: 'Decided' })).toHaveAttribute('href', '/app/approvals?view=decided&q=DEL-410');
    const search = main.getByRole('searchbox', { name: 'Search by Deal reference' });
    await expect(search).toHaveValue('DEL-410');
    await expect(search).toHaveAttribute('placeholder', 'Deal reference');
    await expect(main.getByRole('button', { name: 'Search' })).toBeVisible();
    await expect(main.getByRole('link', { name: 'Clear search' })).toBeVisible();
  });

  test('the search narrows the rows but not the counts; each row says who it waits on', async ({ page }) => {
    await openReady(page, 'qu5-approvals-search');
    const main = page.locator('main');
    await expect(main.getByTestId('approvals-total')).toHaveText('3');
    await expect(main).toContainText('SYN-DEL-410');
    await expect(main).not.toContainText('SYN-DEL-522');
    await expect(main).not.toContainText('SYN-JOD-901');
    await expect(main.locator('[data-slot="waiting-on"]')).toHaveText(['Waiting on: you']);
    // While searching, no "Showing N of M" line and no closing "Nothing waiting" line.
    await expect(main.getByTestId('approvals-showing')).toHaveCount(0);
    await expect(main.getByTestId('approvals-nothing-waiting')).toHaveCount(0);
  });

  test('a search with no match says so, with Clear search', async ({ page }) => {
    await openReady(page, 'qu5-approvals-search-none');
    const main = page.locator('main');
    await expect(main).toContainText('No request waiting for a Deal reference containing “SYN-NONE-1”.');
    await expect(main.locator('[data-slot="approvals-no-match"]').getByRole('link', { name: 'Clear search' })).toHaveAttribute('href', '/app/approvals');
    await expect(main.getByRole('table')).toHaveCount(0);
  });
});

test.describe('QU5 Approvals: Decided', () => {
  test('one read-only table, newest first, with words for each decision', async ({ page }) => {
    await openReady(page, 'qu5-approvals-decided');
    const main = page.locator('main');
    const tabs = main.getByRole('navigation', { name: 'Approvals views' });
    await expect(tabs.getByRole('link', { name: 'Decided' })).toHaveAttribute('aria-current', 'page');
    // On Decided the counts are not read: To approve shows no count.
    await expect(tabs.getByRole('link', { name: /^To approve/ })).toHaveText(/^To approve$/);
    const table = main.getByRole('table');
    await expect(table).toHaveCount(1);
    await expect(table.locator('caption')).toHaveText('Decided in the last 30 days, newest first');
    await expect(table.getByRole('columnheader')).toHaveText(['Request', 'Deal', 'Decision', 'Decided by', 'When']);
    await expect(table.getByRole('row')).toHaveCount(6);
    for (const label of ['Cost above budget', 'Flight fares', 'Trip cancellation charges', 'Change after confirmation', 'Supplier payment']) {
      await expect(table).toContainText(label);
    }
    await expect(table).toContainText('CR-2026-000030');
    await expect(table).toContainText('SP-2026-000004');
    await expect(table).toContainText('Raised by you');
    await expect(table).toContainText('Raised by Synthetic Purchase Colleague');
    await expect(table.getByRole('cell', { name: 'You', exact: true }).first()).toBeVisible();
    await expect(table.locator('[data-slot="status-badge"]').filter({ hasText: 'Approved' }).first()).toBeVisible();
    await expect(table.locator('[data-slot="status-badge"]').filter({ hasText: 'Returned' }).first()).toBeVisible();
    // Every decision pill has an icon and a word, never colour alone.
    for (const pill of await table.locator('[data-slot="status-badge"]').all()) await expect(pill.locator('svg')).toHaveCount(1);
    await expect(table.getByRole('link', { name: 'SYN-JOD-305' })).toHaveAttribute('href', /^\/app\/deals\/[0-9a-f-]{36}$/);
    // Read only: no decision buttons on this tab.
    await expect(main.getByRole('button', { name: /^Approve|^Return|^Details/ })).toHaveCount(0);
    await expect(main.getByTestId('approvals-decided-truncated')).toHaveCount(0);
  });

  test('more than 200: the line says to search', async ({ page }) => {
    await openReady(page, 'qu5-approvals-decided-truncated');
    await expect(page.getByTestId('approvals-decided-truncated')).toHaveText('Showing the newest 200. Search by Deal reference to find an older one.');
  });

  test('the search keeps the Decided tab and narrows the table', async ({ page }) => {
    await openReady(page, 'qu5-approvals-decided-search');
    const main = page.locator('main');
    await expect(main.locator('input[type="hidden"][name="view"]')).toHaveValue('decided');
    await expect(main.getByRole('navigation', { name: 'Approvals views' }).getByRole('link', { name: /^To approve/ })).toHaveAttribute('href', '/app/approvals?q=JOD-30');
    await expect(main.getByRole('table').getByRole('row')).toHaveCount(2);
    await expect(main.getByRole('table')).toContainText('SYN-JOD-305');
  });

  test('no match, empty and failed states', async ({ page }) => {
    await openReady(page, 'qu5-approvals-decided-search-none');
    await expect(page.locator('main')).toContainText('No decision in the last 30 days for a Deal reference containing “SYN-NONE-1”.');
    await expect(page.locator('main [data-slot="approvals-no-match"]').getByRole('link', { name: 'Clear search' })).toHaveAttribute('href', '/app/approvals?view=decided');
    await openReady(page, 'qu5-approvals-decided-empty');
    await expect(page.getByRole('heading', { name: 'Nothing decided in the last 30 days' })).toBeVisible();
    await expect(page.locator('main')).toContainText('Approved and returned requests appear here for 30 days.');
    await openReady(page, 'qu5-approvals-decided-error');
    await expect(page.getByRole('alert').filter({ hasText: 'Decided requests could not be loaded' })).toContainText('Nothing was changed. Reload the page.');
  });

  test('phone width: the table stacks into labelled cards, no sideways scroll', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await openReady(page, 'qu5-approvals-decided');
    await noHorizontalScroll(page, 'qu5-approvals-decided');
    await expect(page.locator('main [data-stack="true"]')).toHaveCount(1);
  });

  test('keyboard: tabs, then the search box and its button, in order', async ({ page }) => {
    await openReady(page, 'qu5-approvals-decided');
    const tabs = page.getByRole('navigation', { name: 'Approvals views' });
    await tabs.getByRole('link', { name: /^To approve/ }).focus();
    await page.keyboard.press('Tab');
    await expect(tabs.getByRole('link', { name: 'Decided' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('searchbox', { name: 'Search by Deal reference' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('search', { name: 'Search by Deal reference' }).getByRole('button', { name: 'Search' })).toBeFocused();
  });
});

test.describe('QU5 Packages to approve: find a deal by part of its reference', () => {
  test('several results, each with its Open button; more than 10 says to type more', async ({ page }) => {
    await openReady(page, 'qu5-accounts-search');
    const main = page.getByRole('main');
    const search = main.getByRole('searchbox', { name: 'Find a deal by its reference' });
    await expect(search).toHaveValue('12345');
    await expect(search).toHaveAttribute('placeholder', 'Deal reference, for example 12345');
    const result = main.locator('[data-slot="accounts-lookup"]');
    await expect(result).toHaveAttribute('role', 'status');
    await expect(result.getByRole('listitem')).toHaveCount(2);
    await expect(result).toContainText('SYN-JDH-12345 · Synthetic package to Udaipur');
    await expect(result).toContainText('Jodhpur · Package submitted');
    await expect(result).toContainText('Jodhpur · No package submitted yet');
    await expect(result.getByRole('link', { name: 'Open SYN-JDH-123450' })).toHaveAttribute('href', /^\/app\/accounts\/deals\/[0-9a-f-]{36}$/);
    await expect(result).toContainText('More than 10 deals match. Type more of the reference.');
  });

  test('too short and none', async ({ page }) => {
    await openReady(page, 'qu5-accounts-search-short');
    await expect(page.locator('main [data-slot="accounts-lookup"]')).toHaveText('Type at least 2 characters of the reference.');
    await openReady(page, 'qu5-accounts-search-none');
    await expect(page.locator('main [data-slot="accounts-lookup"]')).toHaveText(
      'No deal with a reference containing “SYN-NONE-1” in your companies. Check the reference and try again.',
    );
  });
});

test.describe('QU5 Customer payments: search and Waiting on', () => {
  test('the search form keeps the filter; the Waiting on column; the caption names the search', async ({ page }) => {
    await openReady(page, 'qu5-claims-search');
    const main = page.getByRole('main');
    const form = main.getByRole('search', { name: 'Find a payment by Deal reference' });
    await expect(form.getByRole('searchbox', { name: 'Find a payment by Deal reference' })).toHaveValue('12345');
    await expect(form.getByRole('searchbox')).toHaveAttribute('placeholder', 'Deal reference, for example 12345');
    await expect(form.locator('input[type="hidden"][name="filter"]')).toHaveValue('all');
    await expect(form.getByRole('button', { name: 'Search' })).toBeVisible();
    await expect(form.getByRole('link', { name: 'Clear search' })).toBeVisible();
    // The filter tabs keep the reference.
    await expect(main.getByRole('navigation', { name: 'Customer payment filters' }).getByRole('link', { name: /^Checked/ })).toHaveAttribute('href', /ref=12345/);
    const table = main.getByRole('table');
    await expect(table.getByRole('columnheader')).toHaveText(['Payment', 'Paid on', 'Amount', 'Status', 'Next step', 'Waiting on', 'Reported by']);
    await expect(table.locator('td[data-label="Waiting on"]')).toHaveText(['Accounts', 'Nobody, checked']);
    await expect(table.locator('caption')).toHaveText('2 payments · All, reference containing “12345”');
  });

  test('a search with no match says so under the filter', async ({ page }) => {
    await openReady(page, 'qu5-claims-search-none');
    await expect(page.getByRole('heading', { name: 'No payment found' })).toBeVisible();
    await expect(page.getByRole('main')).toContainText('No reported payment on a Deal reference containing “SYN-NONE-1” under this filter.');
  });
});
