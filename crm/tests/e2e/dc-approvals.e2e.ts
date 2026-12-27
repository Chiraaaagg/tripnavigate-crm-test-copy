import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, open } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Declutter DC5 (Manager approvals), gallery part: the dc-approvals preview
 * states (src/app/preview/[state]/purchase-money-states.tsx, synthetic props
 * and stand-in actions) on the mock `next dev` server.
 *
 *   - Three groups in a fixed order (costs above budget with flight fares,
 *     trip cancellation charges, changes after confirmation), one table each,
 *     an empty group not shown, no summary chips and none of the removed kinds.
 *   - Approve, Return and Details on each row; Details opens a side drawer
 *     with a "Note" box; a return with a short note is refused on the page and
 *     the typed text stays; a server refusal keeps the typed text too.
 *   - A person's own request shows disabled actions with the reason.
 *   - axe at 1440 and 390, one h1, no sideways scroll at 390 and 200 % zoom.
 *
 * The real decisions (approve and return of each kind against the database)
 * are journeys: tests/e2e/acc2-cancellation.real.e2e.ts and the owners'
 * journeys listed in the DC5 build note.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = [
  'dc-approvals',
  'dc-approvals-own',
  'dc-approvals-details-cost',
  'dc-approvals-details-cancel',
  'dc-approvals-details-change',
  'dc-approvals-details-own',
  'dc-approvals-return-short',
  'dc-approvals-refused',
  'dc-approvals-unknown',
  'dc-approvals-more',
  'dc-approvals-empty',
  'dc-approvals-loading',
];

const REMOVED_KINDS = /supplier payments|company funding|bank details|suppliers to verify|write-offs|rate contracts|refunds to approve/i;

async function openReady(page: Page, state: string) {
  await open(page, state);
  await waitForHydration(page);
}

accessibilitySuite('DC5 Approvals: accessibility', STATES);

test.describe('DC5 Approvals: layout', () => {
  test('three groups in order, one table each, the total and no chips or removed kinds', async ({ page }) => {
    await openReady(page, 'dc-approvals');
    const main = page.locator('main');
    await expect(main.getByRole('heading', { level: 1, name: 'Approvals' })).toBeVisible();
    await expect(main.getByRole('heading', { level: 2, name: /^Waiting for you/ })).toBeVisible();
    await expect(main.getByTestId('approvals-total')).toHaveText('5');
    const titles = await main.getByRole('heading', { level: 3 }).allTextContents();
    expect(titles.map((t) => t.replace(/\s*\d[\d,]*\s*$/, '').trim())).toEqual(['Costs above budget', 'Trip cancellation charges', 'Changes after confirmation']);
    await expect(main.getByRole('table')).toHaveCount(3);
    for (const name of ['Request', 'Deal', 'Amount', 'Decision']) await expect(main.getByRole('columnheader', { name }).first()).toBeVisible();
    await expect(main).toContainText(/₹[0-9,]+\.[0-9]{2} above budget/);
    await expect(main.getByTestId('approvals-nothing-waiting')).toHaveCount(0);
    await expect(main).not.toContainText(REMOVED_KINDS);
    await expect(main.getByRole('navigation', { name: /by kind/ })).toHaveCount(0);
  });

  test('a group with nothing waiting is not shown; the empty state names the three kinds', async ({ page }) => {
    await openReady(page, 'dc-approvals-empty');
    const main = page.locator('main');
    // Issues batch 5 (QU5): the empty state's title is "Nothing to approve".
    await expect(main).toContainText('Nothing to approve');
    await expect(main).toContainText('Costs above budget, cancellation charges and changes after confirmation appear here.');
    await expect(main.getByRole('table')).toHaveCount(0);
  });

  test('a group that could not be read says so instead of showing nothing', async ({ page }) => {
    await openReady(page, 'dc-approvals-unknown');
    const main = page.locator('main');
    await expect(main).toContainText('Trip cancellation charges could not be loaded');
    await expect(main).toContainText('Changes after confirmation could not be loaded');
    await expect(main.getByRole('table')).toHaveCount(1);
  });

  test('more waiting than shown: the group says how many are on the page', async ({ page }) => {
    await openReady(page, 'dc-approvals-more');
    const costs = page.locator('main section[data-group="costs"]');
    await expect(costs.getByTestId('approvals-showing')).toContainText('Showing 2 of 62.');
    await expect(page.getByTestId('approvals-total')).toHaveText('65');
  });
});

test.describe('DC5 Approvals: decisions', () => {
  test('own requests: Approve and Return are shown disabled with the reason; nothing can post', async ({ page }) => {
    await openReady(page, 'dc-approvals-own');
    const main = page.locator('main');
    await expect(main).toContainText('You can’t approve your own price. Another Manager decides.');
    await expect(main).toContainText('You entered a charge on this trip, so another Manager decides.');
    const approves = main.getByRole('button', { name: /^Approve\b/ });
    const count = await approves.count();
    expect(count).toBeGreaterThan(0);
    for (let i = 0; i < count; i++) await expect(approves.nth(i)).toHaveAttribute('aria-disabled', 'true');
    // QU5: the Deal reference search is a GET form; no decision form is on the page.
    await expect(main.locator('form:not([role="search"])')).toHaveCount(0);
  });

  test('Details opens the drawer with the facts and a Note box; Escape closes it and focus returns', async ({ page }) => {
    await openReady(page, 'dc-approvals');
    const trigger = page.getByRole('button', { name: /^Details of flight fares for SYN-JOD-901$/ });
    await trigger.click();
    const drawer = page.getByRole('dialog');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('heading', { name: /Flight fares · SYN-JOD-901/ })).toBeVisible();
    await expect(drawer.getByLabel('Note')).toBeVisible();
    await expect(drawer).toContainText('Needed to return it (10 to 500 characters).');
    await expect(drawer.getByRole('button', { name: 'Approve' })).toBeVisible();
    await expect(drawer.getByRole('button', { name: 'Return to Flight' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('a return with a short note is refused on the page and the typed text stays', async ({ page }) => {
    await openReady(page, 'dc-approvals');
    await page.getByRole('button', { name: /^Details of flight fares for SYN-JOD-901$/ }).click();
    const drawer = page.getByRole('dialog');
    const note = drawer.getByLabel('Note');
    await note.fill('Too high');
    await drawer.getByRole('button', { name: 'Return to Flight' }).click();
    await expect(drawer).toContainText('Not returned: say why, in 10 to 500 characters.');
    await expect(note).toHaveValue('Too high');
    await expect(note).toHaveAttribute('aria-invalid', 'true');
    await expect(note).toBeFocused();
  });

  test('the preview of a short note shows the same refusal', async ({ page }) => {
    await openReady(page, 'dc-approvals-return-short');
    const drawer = page.getByRole('dialog');
    await expect(drawer).toContainText('Not returned: say why, in 10 to 500 characters.');
    await expect(drawer.getByLabel('Note')).toHaveValue('Too high');
  });

  test('a server refusal keeps the typed note', async ({ page }) => {
    await openReady(page, 'dc-approvals-refused');
    const drawer = page.getByRole('dialog');
    await expect(drawer.getByRole('alert').filter({ hasText: 'Not saved:' })).toBeVisible();
    await expect(drawer.getByLabel('Note')).toHaveValue('Approved after a call with the customer today.');
  });

  test('a change after confirmation: the note is optional to approve', async ({ page }) => {
    await openReady(page, 'dc-approvals-details-change');
    const drawer = page.getByRole('dialog');
    await expect(drawer).toContainText('Needed to return it (10 to 500 characters). Optional to approve.');
    await expect(drawer.getByRole('button', { name: 'Return to the Sales owner' })).toBeVisible();
  });

  test('a cost above budget can only be approved: no Return on the row or in the drawer', async ({ page }) => {
    await openReady(page, 'dc-approvals-details-cost');
    const drawer = page.getByRole('dialog');
    await expect(drawer).toContainText('Differs from contract');
    await expect(drawer.getByRole('button', { name: 'Approve' })).toBeVisible();
    await expect(drawer.getByRole('button', { name: /^Return/ })).toHaveCount(0);
  });

  test('Details of an own request: the reason, no decision buttons', async ({ page }) => {
    await openReady(page, 'dc-approvals-details-own');
    const drawer = page.getByRole('dialog');
    await expect(drawer).toContainText('You cannot decide this one');
    await expect(drawer).toContainText('You can’t approve your own price. Another Manager decides.');
    await expect(drawer.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await expect(drawer.getByLabel('Note')).toHaveCount(0);
  });

  test('the cancellation drawer says nothing about refund payouts or a second Accounts check', async ({ page }) => {
    await openReady(page, 'dc-approvals-details-cancel');
    const drawer = page.getByRole('dialog');
    await expect(drawer).toContainText('Charges kept (suppliers and airlines)');
    await expect(drawer).not.toContainText(/refund payout|second (Accounts )?check|Accounts checks again/i);
  });
});
