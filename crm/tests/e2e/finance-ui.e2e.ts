import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { pageReady } from '../helpers/page-ready';

/**
 * Phase 5A Accounts screens through the design-preview gallery (synthetic
 * props, no Supabase, stub actions that save nothing). Not evidence of a real
 * journey: the database half lives in tests/db/finance-*.test.ts and
 * tests/supabase/finance-*.real.test.ts.
 */

const states = [
  'finance-queue',
  'finance-loading',
  'finance-queue-truncated',
  'finance-queue-later-page',
  'finance-queue-end',
  'finance-queue-empty',
  'finance-queue-filter-empty',
  'finance-queue-lookup-found',
  'finance-queue-lookup-missing',
  'finance-deal-detail',
  // Declutter DC4: the Accounts deal page has three tabs (Package · Receipts · Documents); each tab of
  // the main fixture is checked too, and the old ?tab=money address (it opens Receipts).
  'finance-deal-detail--package',
  'finance-deal-detail--receipts',
  'finance-deal-detail--documents',
  'finance-deal-detail--money',
  'finance-deal-blocked--receipts',
  'finance-deal-record-open',
  'finance-deal-refunds-empty',
  'finance-deal-dues-error',
  'finance-deal-blocked',
  'finance-deal-not-live',
  'finance-deal-partly-live',
  'finance-deal-cash-off',
  'finance-deal-no-booking',
  'finance-deal-returned',
  'finance-deal-approved-after-return',
  'finance-deal-unknown-outcome',
  'finance-deal-not-found',
  'finance-cash',
  // R4 (A8): the second branch tab, and the deposit and cash count drawers open with a refusal.
  'finance-cash-jodhpur',
  'finance-cash-deposit-error',
  'finance-cash-count-error',
  'finance-cash-truncated',
  'finance-cash-awaiting-verification',
  'finance-cash-unavailable',
  'finance-cash-empty',
  'finance-policy',
  'finance-policy-error',
  'finance-policy-readonly',
  'finance-no-access',
  'finance-policy-no-access',
  'finance-not-configured',
];

const DISCLAIMER = 'Receipt numbers are internal and are not tax invoices.';
/** Preview states that show the Money rules page (MoneyRulesView, Settings frame). */
const MONEY_RULES_STATES = new Set(['finance-policy', 'finance-policy-error', 'finance-policy-readonly']);
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function axe(page: Page) {
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity),
  );
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  return results.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`);
}

async function noHorizontalScroll(page: Page) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

async function open(page: Page, state: string) {
  await page.goto(`/preview/${state}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeAttached();
  await pageReady(page);
}

/** R4: "Record receipt" at the top of the deal page opens the form in a drawer (a dialog, outside main). DC4: one step. */
async function recordDrawer(page: Page) {
  await page.getByRole('button', { name: 'Record receipt', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Record receipt' });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** R4: receipts are rows; each row's facts, proof files and other actions sit in its folded Details. */
async function openReceiptDetails(page: Page) {
  const folds = page.getByRole('main').locator('summary').filter({ hasText: /Details of receipt/ });
  for (const fold of await folds.all()) await fold.click();
}

const receiptsTable = (page: Page) => page.getByRole('table', { name: /Customer receipts/ });

test.describe('Phase 5A previews: accessibility and the disclaimer on desktop and 390 px', () => {
  for (const state of states) {
    test(`axe clean, one h1, disclaimer: ${state}`, async ({ page }) => {
      await open(page, state);
      expect(await axe(page)).toEqual([]);
      // R1: a refused policy change opens its dialog again; the modal dialog hides the page (aria-modal),
      // so the page's own h1 and the disclaimer are found in the markup then.
      const dialogOpen = (await page.getByRole('dialog').count()) > 0;
      expect(await (dialogOpen ? page.locator('h1') : page.getByRole('heading', { level: 1 })).count()).toBe(1);
      const scope = dialogOpen ? page.locator('main') : page.getByRole('main');
      if (MONEY_RULES_STATES.has(state)) {
        // Declutter (DC6, integration 85830974): the policy states render MoneyRulesView, as the live Money rules page
        // does: its own heading and no receipt disclaimer (receipts are not on this page).
        // With the refused-change dialog open the page is aria-hidden, so the heading is found in the markup.
        if (dialogOpen) await expect(scope.locator('h2').filter({ hasText: /^Money rules$/ })).toHaveCount(1);
        else await expect(scope.getByRole('heading', { level: 2, name: 'Money rules' })).toBeVisible();
        await expect(scope.getByText(DISCLAIMER)).toHaveCount(0);
      } else {
        await expect(scope.getByText(DISCLAIMER)).toBeVisible();
      }
    });
    test(`390 px, no sideways scroll: ${state}`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, state);
      await noHorizontalScroll(page);
      expect(await axe(page)).toEqual([]);
    });
  }
});

test.describe('Phase 5A money and wording', () => {
  test('Packages to approve: Deal · Hotels · Customer money in · Status · Next step, en-IN grouping and no total', async ({ page }) => {
    await open(page, 'finance-queue');
    const table = page.getByRole('table');
    await expect(table.getByRole('columnheader')).toHaveText(['Deal', 'Hotels', 'Customer money in', 'Status', 'Next step']);
    await expect(table).toContainText('Waiting for Accounts');
    await expect(table).toContainText('Returned to Sales');
    // 10000000000 paise = ₹10,00,00,000.00 (BigInt formatting, Indian grouping).
    await expect(table).toContainText('₹10,00,00,000.00');
    await expect(table).toContainText('₹42,000.50');
    await expect(page.getByRole('main')).not.toContainText(/total received|grand total/i);
    await expect(table.locator('tfoot')).toHaveCount(0);
  });

  test('deal detail shows the money figures separately and the selling total on Package', async ({ page }) => {
    // The old ?tab=money address opens Receipts, where the figures sit.
    await open(page, 'finance-deal-detail--money');
    await expect(page.getByRole('navigation', { name: 'Deal sections' }).getByRole('link', { name: /^Receipts/ })).toHaveAttribute('aria-current', 'page');
    const money = page.getByRole('region', { name: 'Deal money' });
    await expect(money).toContainText('Customer money received');
    await expect(money).toContainText('₹42,000.50');
    // Shown only because they are not zero in this fixture.
    await expect(money).toContainText('Not verified');
    await expect(money).toContainText('₹40,000.00');
    await expect(money).toContainText('Cheques not cleared');
    await expect(money).toContainText('₹50,000.00');
    // The sum (₹1,32,000.50) is never shown.
    await expect(page.getByRole('main')).not.toContainText('₹1,32,000.50');
    await open(page, 'finance-deal-detail--package');
    await expect(page.getByRole('main')).not.toContainText('₹1,32,000.50');
    const pkg = page.getByRole('region', { name: 'Package', exact: true });
    await expect(pkg).toContainText('₹1,23,456.00');
    // Echo-B L5: the sum is never shown on any tab.
    for (const tab of ['receipts', 'documents', 'package'] as const) {
      await open(page, `finance-deal-detail--${tab}`);
      await expect(page.getByRole('main'), tab).not.toContainText('₹1,32,000.50');
    }
  });

  test('every receipt status has its word (Verified, Cheque not cleared, Not verified)', async ({ page }) => {
    await open(page, 'finance-deal-detail--receipts');
    const list = receiptsTable(page);
    for (const label of [
      'Not verified',
      'Verified',
      'Cheque not cleared',
      'Cheque bounced',
      'Cheque stopped',
      'Cheque cancelled',
      'Rejected (details typed wrongly)',
      'Rejected (money not received)',
      'Reversed (money not received)',
    ]) {
      await expect(list, label).toContainText(label);
    }
    // Receipts not verified yet come first; every older word for the same states is gone from this page.
    await expect(list.locator('tbody').first()).toContainText('Not verified');
    for (const old of ['Awaiting verification', 'Cheque awaiting bank clearance', 'Cheque waiting for the bank', 'Not checked yet']) await expect(list, old).not.toContainText(old);
  });

  test('blocked actions show the contract reason next to an unavailable button', async ({ page }) => {
    await open(page, 'finance-deal-blocked--receipts');
    let main = page.getByRole('main');
    await openReceiptDetails(page);
    for (const reason of [
      'You recorded this receipt. Another Accounts person must do this step.',
      'You verified this receipt. Another Accounts person must reverse it.',
      'You own or sell this Deal. Another Accounts person must do this step.',
      'Upload the required proof first.',
      'This cash is in a deposit that is not verified. Verify or reject the deposit first.',
    ]) {
      await expect(main.getByText(reason).first(), reason).toBeVisible();
    }
    const verify = main.getByRole('button', { name: 'Verify receipt' }).first();
    await expect(verify).toHaveAttribute('aria-disabled', 'true');
    await expect(verify).toHaveAccessibleDescription('You recorded this receipt. Another Accounts person must do this step.');
    // The Deal owner or seller never approves their own deal's package (Package tab).
    await open(page, 'finance-deal-blocked--package');
    main = page.getByRole('main');
    const approve = main.getByRole('button', { name: 'Approve package' });
    await expect(approve).toHaveAttribute('aria-disabled', 'true');
    await expect(approve).toHaveAccessibleDescription('You own or sell this Deal. Another Accounts person must do this step.');
    await expect(main.getByRole('form', { name: 'Approve package' })).toHaveCount(0);
  });

  test('a cheque that needs bank proof shows why clearing is unavailable', async ({ page }) => {
    await open(page, 'finance-deal-detail--receipts');
    await openReceiptDetails(page);
    const clear = page.getByRole('button', { name: 'Mark cheque cleared' });
    await expect(clear).toHaveAttribute('aria-disabled', 'true');
    // Declutter DC4 ("Cheque blocked"): the short line says where the proof goes.
    await expect(clear).toHaveAccessibleDescription('Upload the bank proof first, in Details.');
    await expect(page.getByRole('button', { name: 'Re-present cheque' })).toHaveAccessibleDescription('This payment mode is not live yet.');
  });

  test('Return package: one reason box that Sales sees in Book now; a refusal keeps the typed reason', async ({ page }) => {
    await open(page, 'finance-deal-returned--package');
    await expect(page.getByRole('main')).toContainText('Return reason:');
    await expect(page.getByRole('main')).not.toContainText('visible inside Accounts only');
    await open(page, 'finance-deal-detail--package');
    await page.getByText('Return package', { exact: true }).first().click();
    const form = page.getByRole('form', { name: 'Return package' });
    const reason = form.getByLabel('Reason');
    await expect(reason).toHaveAccessibleDescription(/Say what to fix in 10 to 500 characters\. Sales sees it in Book now\./);
    await expect(form.getByRole('textbox')).toHaveCount(1);
    await reason.fill('Hotel dates differ from the itinerary.');
    await form.getByRole('button', { name: 'Return package' }).click();
    await expect(form.getByRole('alert')).toContainText('Design preview: nothing is saved.');
    await expect(form.getByLabel('Reason')).toHaveValue('Hotel dates differ from the itinerary.');
  });

  test('not-live modes: honest status and no working record button', async ({ page }) => {
    await open(page, 'finance-deal-not-live--receipts');
    const record = await recordDrawer(page);
    await expect(record).toContainText('No payment mode is switched on yet.');
    const modes = record.getByRole('group', { name: 'How did the customer pay?' });
    await expect(modes.getByText('Not available yet', { exact: true })).toHaveCount(4);
    const button = record.getByRole('button', { name: 'Record receipt' });
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    await expect(button).toHaveAccessibleDescription('This payment mode is not live yet.');
  });

  test('partly live: live modes record, others explain', async ({ page }) => {
    await open(page, 'finance-deal-partly-live--receipts');
    const record = await recordDrawer(page);
    await expect(record.getByRole('button', { name: 'Record receipt' })).not.toHaveAttribute('aria-disabled', 'true');
    await record.getByRole('radio', { name: /Cheque/ }).check();
    await expect(record.getByRole('button', { name: 'Record receipt' })).toHaveAttribute('aria-disabled', 'true');
    await record.getByRole('radio', { name: /UPI/ }).check();
    await expect(record.getByLabel('UPI transaction reference')).toBeVisible();
  });

  test('record form fields follow the mode; cash shows the policy caps; the proof is part of the one step', async ({ page }) => {
    await open(page, 'finance-deal-detail--receipts');
    const record = await recordDrawer(page);
    await expect(record).toContainText('One receipt can be at most ₹1,00,00,000.00.');
    await expect(record.getByLabel('Reference or UTR')).toBeVisible();
    await expect(record.getByLabel('Payment proof')).toHaveAttribute('type', 'file');
    await expect(record).not.toContainText('Another Accounts person must check it');
    await record.getByRole('radio', { name: /Cash/ }).check();
    await expect(record).toContainText('Cash from 1 payer in 1 day, all branches, at most ₹49,999.00.');
    await expect(record).toContainText('Cash for this trip in total: at most ₹49,999.00.');
    await expect(record.getByLabel('Cash collected by')).toBeVisible();
    await expect(record.getByLabel('Reference or UTR')).toHaveCount(0);
    // Owner decision 4 Dec 2026: cash needs proof too, a proof file or a payment reference (at least one).
    const cashProof = record.getByRole('group', { name: 'Proof of payment' });
    await expect(cashProof).toContainText('Add a proof file or a payment reference.');
    await expect(cashProof.getByLabel('Payment reference')).not.toHaveAttribute('required', /.*/);
    await expect(cashProof.getByLabel('Payment proof')).toHaveAttribute('type', 'file');
    await record.getByRole('radio', { name: /Cheque/ }).check();
    await expect(record.getByLabel('MICR code')).toBeVisible();
    await expect(record.getByLabel('Cheque number')).toBeVisible();
    await expect(record.getByLabel('Cheque image')).toHaveAttribute('type', 'file');
    // Declutter DC4: no "Account payee" tick on a new receipt.
    await expect(record.getByLabel(/Account payee/)).toHaveCount(0);
    await expect(record).toContainText('It counts as money when the bank clears the cheque.');
    await expect(record.getByLabel('Payer PAN')).toBeVisible();
    await expect(record.getByLabel('Payer mobile')).toBeVisible();
  });

  test('cash off by policy explains itself', async ({ page }) => {
    await open(page, 'finance-deal-cash-off--receipts');
    const record = await recordDrawer(page);
    await record.getByRole('radio', { name: /Cash/ }).check();
    await expect(record.getByText(/Cash is switched off in Money rules/).first()).toBeVisible();
    await expect(record.getByRole('button', { name: 'Record receipt' })).toHaveAttribute('aria-disabled', 'true');
  });

  test('a stub submit answers with an error and keeps typed values (no fake success)', async ({ page }) => {
    await open(page, 'finance-deal-detail--receipts');
    const record = await recordDrawer(page);
    await record.getByLabel('Amount received (₹)').fill('1234.50');
    await record.getByLabel('Payer name').fill('Synthetic Payer Z');
    await record.getByRole('button', { name: 'Record receipt' }).click();
    await expect(record.getByRole('alert')).toContainText('Design preview: nothing is saved.');
    await expect(record.getByLabel('Amount received (₹)')).toHaveValue('1234.50');
    await expect(record.getByLabel('Payer name')).toHaveValue('Synthetic Payer Z');
    await expect(record.getByRole('status').filter({ hasText: 'Done:' })).toHaveCount(0);
  });

  test('cash page: overdue, stale and custody items, deposits and counts', async ({ page }) => {
    await open(page, 'finance-cash');
    const delhi = page.getByRole('region', { name: 'Delhi' });
    for (const text of [
      'Verified cash not deposited in time',
      'Cash recorded but not verified in time',
      'Reversed cash still at the branch',
      'Daily cash count missing',
      'Daily cash count awaiting verification',
      'Verified cash count is out of date',
      'Out of date: count again',
    ]) {
      await expect(delhi.getByText(text).first(), text).toBeVisible();
    }
    await expect(delhi).toContainText('Verified cash in hand');
    await expect(delhi).toContainText('Cash recorded, not verified');
    await expect(delhi.getByRole('button', { name: 'Verify deposit SYN-DEP-0007' })).toBeVisible();
    await expect(delhi.getByText('You recorded this deposit. Another Accounts person must do this step.').first()).toBeVisible();
    await expect(delhi).toContainText('−₹100.00');
    // R4 (A8): one branch at a time, as a tab per branch; the page opens on the first branch with work (Delhi).
    await expect(page.getByRole('region', { name: 'Jodhpur' })).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Branches' }).getByRole('link', { name: /^Jodhpur/ })).toBeVisible();
    await open(page, 'finance-cash-jodhpur');
    await expect(page.getByRole('region', { name: 'Jodhpur' })).toContainText('Nothing unresolved at this branch.');
  });

  test('policy page (R1): summary on top, one Change opening the edit form, scheduled changes, history folded', async ({ page }) => {
    await open(page, 'finance-policy');
    await expect(page.getByRole('region', { name: 'Current rules' })).toContainText('Version 2 in force');
    await expect(page.getByRole('region', { name: 'Legal limits' })).toContainText('₹1,99,999.00');
    await expect(page.getByRole('region', { name: 'Legal limits' }).getByRole('textbox')).toHaveCount(0);
    await expect(page.getByRole('list', { name: 'Scheduled money rules versions' })).toContainText('Version 3 · scheduled');
    // History is folded; opening it shows every version.
    await expect(page.getByRole('list', { name: 'Money rules versions, newest first' })).toBeHidden();
    await page.locator('#pol-history summary').click();
    await expect(page.getByRole('list', { name: 'Money rules versions, newest first' }).getByRole('listitem')).toHaveCount(2);
    // The form is not on the page until "Change the policy" opens it.
    await expect(page.getByRole('form', { name: 'Schedule new money rules version' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Change rules' }).click();
    const form = page.getByRole('dialog', { name: 'Change rules' }).getByRole('form', { name: 'Schedule new money rules version' });
    await expect(form.getByLabel('Reason for change')).toBeVisible();
    await expect(form.getByLabel('Takes effect at (IST)')).toBeVisible();
    await expect(form.getByLabel('Largest single receipt (₹)')).toHaveValue('10000000');
  });

  test('read-only policy (Money rules): no Change button, the read-only line says who can change it', async ({ page }) => {
    await open(page, 'finance-policy-readonly');
    await expect(page.getByRole('region', { name: 'Current rules' })).toContainText('Version 2 in force');
    await expect(page.getByRole('button', { name: 'Change rules' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Current rules' })).toContainText('You can read these rules but not change them.');
    await expect(page.getByRole('list', { name: 'Scheduled money rules versions' })).toHaveCount(0);
    // Declutter: no link to the closed company accounts page from Money rules.
    await expect(page.getByRole('main').locator('a[href^="/app/accounts/destinations"]')).toHaveCount(0);
  });

  test('policy error state marks the exact fields (the dialog opens again with the refusal)', async ({ page }) => {
    await open(page, 'finance-policy-error');
    const form = page.getByRole('dialog', { name: 'Change rules' }).getByRole('form', { name: 'Schedule new money rules version' });
    await expect(form.getByRole('alert')).toBeVisible();
    await expect(form.getByLabel('Cash per trip (₹)')).toHaveAttribute('aria-invalid', 'true');
    await expect(form.getByLabel('Cash per trip (₹)')).toHaveAccessibleDescription(/At most ₹1,99,999\.00/);
    await expect(form.getByLabel('Reason for change')).toHaveAttribute('aria-invalid', 'true');
  });

  test('navigation: the Accounts group for Accounts staff, Money rules under Settings for the owner', async ({ page }) => {
    await open(page, 'finance-queue');
    const nav = page.getByRole('navigation', { name: 'Main' });
    // Declutter DC0: the first Accounts link is "Packages to approve" (it was "To check").
    await expect(nav.getByRole('link', { name: 'Packages to approve', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(nav.getByRole('group', { name: 'Accounts' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Settings', exact: true })).toHaveCount(0);
    await open(page, 'finance-policy');
    await expect(nav.getByRole('group', { name: 'Settings' }).getByRole('link', { name: 'Settings', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Money rules' })).toHaveAttribute('aria-current', 'page');
    await expect(nav.getByRole('link', { name: 'Packages to approve', exact: true })).toHaveCount(0);
    await open(page, 'finance-no-access');
    await expect(nav.getByRole('link', { name: 'Packages to approve', exact: true })).toHaveCount(0);
  });
});

test.describe('Phase 5A keyboard', () => {
  test('queue filters and the one search are reachable by keyboard with the current filter marked', async ({ page }) => {
    await open(page, 'finance-queue-lookup-found');
    const filters = page.getByRole('navigation', { name: 'Package filters' });
    await expect(filters.getByRole('link', { name: /^Waiting for Accounts/ })).toHaveAttribute('aria-current', 'page');
    const input = page.getByRole('searchbox', { name: 'Deal reference' });
    await expect(input).toHaveValue('SYN-JDH-009');
    await input.focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('search', { name: 'Find Deal' }).getByRole('button', { name: 'Search' })).toBeFocused();
    await expect(page.getByRole('status').filter({ hasText: 'SYN-JDH-009' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open SYN-JDH-009' })).toHaveAttribute('href', '/app/accounts/deals/d5000000-0000-4000-8000-000000000009');
  });

  test('payment mode radios change with arrow keys and reveal the right fields', async ({ page }) => {
    await open(page, 'finance-deal-detail--receipts');
    const record = await recordDrawer(page);
    const bank = record.getByRole('radio', { name: /Bank transfer/ });
    await bank.focus();
    await page.keyboard.press('ArrowRight');
    await expect(record.getByRole('radio', { name: /UPI/ })).toBeChecked();
    await expect(record.getByLabel('UPI transaction reference')).toBeVisible();
  });

  test('a reject form opens from the keyboard and focuses into its fields', async ({ page }) => {
    await open(page, 'finance-deal-detail--receipts');
    await openReceiptDetails(page);
    const summary = page.locator('summary').filter({ hasText: 'Reject receipt' }).first();
    await summary.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('What happened').first()).toBeFocused();
  });
});

test.describe('Phase 5A retry identity and review states', () => {
  test('a refusal with a known token issues a new requestId; values stay', async ({ page }) => {
    await open(page, 'finance-deal-detail--receipts');
    const record = await recordDrawer(page);
    const form = record.getByRole('form', { name: 'Record receipt' });
    const before = await form.locator('input[name="requestId"]').inputValue();
    await record.getByLabel('Payer name').fill('Synthetic Payer Y');
    await record.getByRole('button', { name: 'Record receipt' }).click();
    await expect(record.getByRole('alert')).toContainText('Design preview: nothing is saved.');
    await expect(form.locator('input[name="requestId"]')).not.toHaveValue(before);
    await expect(record.getByLabel('Payer name')).toHaveValue('Synthetic Payer Y');
  });

  test('an unknown outcome keeps the same requestId so a resubmit replays', async ({ page }) => {
    await open(page, 'finance-deal-unknown-outcome--receipts');
    const record = await recordDrawer(page);
    const form = record.getByRole('form', { name: 'Record receipt' });
    const before = await form.locator('input[name="requestId"]').inputValue();
    await record.getByLabel('Amount received (₹)').fill('500');
    await record.getByRole('button', { name: 'Record receipt' }).click();
    await expect(record.getByRole('alert')).toContainText('Save not confirmed.');
    // Nobody knows the outcome, so the message never claims that nothing was saved.
    await expect(record.getByRole('alert')).not.toContainText(/not saved|nothing was saved/i);
    await expect(form.locator('input[name="requestId"]')).toHaveValue(before);
    await expect(record.getByLabel('Amount received (₹)')).toHaveValue('500');
    await record.getByRole('button', { name: 'Record receipt' }).click();
    await expect(record.getByRole('alert')).toContainText('Save not confirmed.');
    await expect(form.locator('input[name="requestId"]')).toHaveValue(before);
  });

  // R4 review P2-2: the drawer unmounts its content when it closes; the form state lives above it, so a
  // resubmit after reopening still replays the same request (no second cash or bank receipt).
  test('closing and reopening the receipt drawer after an unknown outcome posts the same requestId', async ({ page }) => {
    // The stand-in action leaves the outcome unconfirmed and names the request id the server received,
    // so each post is read from the server's own answer (a multipart action body is not visible to the test).
    await open(page, 'finance-deal-unknown-outcome-echo--receipts');
    let record = await recordDrawer(page);
    const idField = () => record.getByRole('form', { name: 'Record receipt' }).locator('input[name="requestId"]');
    const before = await idField().inputValue();
    expect(before).toMatch(/^[0-9a-f-]{36}$/);
    await record.getByLabel('Amount received (₹)').fill('500');
    await record.getByRole('button', { name: 'Record receipt' }).click();
    await expect(record.getByRole('alert')).toContainText(`Request id received: ${before}, amount ₹500.`);
    await expect(idField()).toHaveValue(before);
    await page.keyboard.press('Escape');
    await expect(record).toBeHidden();
    record = await recordDrawer(page);
    // After reopening: the same id in the form, the typed amount kept, and the earlier answer still shown.
    await expect(idField()).toHaveValue(before);
    await expect(record.getByLabel('Amount received (₹)')).toHaveValue('500');
    // The resubmit replays the same request (no second cash or bank receipt): the server receives the same id.
    // A changed amount tells this answer apart from the first one, which is still on screen.
    await record.getByLabel('Amount received (₹)').fill('600');
    await record.getByRole('button', { name: 'Record receipt' }).click();
    await expect(record.getByRole('alert')).toContainText(`Request id received: ${before}, amount ₹600.`);
    await expect(idField()).toHaveValue(before);
  });

  test('an approved package never shows an earlier return reason as current', async ({ page }) => {
    await open(page, 'finance-deal-approved-after-return--package');
    const pkg = page.getByRole('region', { name: 'Package', exact: true });
    await expect(pkg).toContainText('Package approved for every hotel in it.');
    await expect(pkg).not.toContainText('Return reason');
    await expect(pkg).not.toContainText('Old reason from before the fix');
    await expect(pkg.getByRole('button', { name: 'Approve package' })).toHaveCount(0);
  });

  test('cash page says reversed cash custody is resolved outside the CRM', async ({ page }) => {
    await open(page, 'finance-cash');
    const delhi = page.getByRole('region', { name: 'Delhi' });
    await expect(delhi).toContainText('Settle it with the branch and the owner; it stays listed here.');
    await expect(delhi).toContainText('Physical cash held for reversed receipts is not included');
  });
});

test.describe('R4 Packages to approve and the Accounts view of a Deal (declutter DC4)', () => {
  test('Packages to approve: no section tabs, one search, filter chips and one row button per deal', async ({ page }) => {
    await open(page, 'finance-queue');
    const main = page.getByRole('main');
    // Declutter DC0: the section keeps one page, so no section tab strip is drawn (R4 draws one for two or more).
    await expect(page.getByRole('navigation', { name: /sections$/ })).toHaveCount(0);
    // One search field; the old "Find a deal by reference" card and the "Also in Accounts" links are gone.
    await expect(main.getByRole('searchbox')).toHaveCount(1);
    await expect(main.getByRole('heading', { name: 'Find a deal by reference' })).toHaveCount(0);
    await expect(main).not.toContainText('Also in Accounts');
    // Three chips: waiting, returned, all. The receipt filters stay reachable by address only.
    const chips = main.getByRole('navigation', { name: 'Package filters' });
    await expect(chips.getByRole('link')).toHaveText([/^Waiting for Accounts/, /^Returned to Sales/, /^All/]);
    await expect(chips.getByRole('link', { name: /^All/ })).toHaveAttribute('aria-current', 'page');
    await expect(main.locator('[data-slot="more-chips"]')).toHaveCount(0);
    // One row button, named with its deal, opening the tab of the next step: the package first.
    const table = main.getByRole('table');
    await expect(table.getByRole('link', { name: 'Open package SYN-DEL-001' })).toHaveAttribute('href', '/app/accounts/deals/d5000000-0000-4000-8000-000000000001?tab=package');
    await expect(table.getByRole('link', { name: /SYN-DEL-002$/ })).toHaveCount(0);
    await expect(table.getByRole('link', { name: 'Verify SYN-DEL-004' })).toHaveAttribute('href', '/app/accounts/deals/d5000000-0000-4000-8000-000000000004?tab=receipts');
    await expect(table.getByRole('link', { name: 'Open receipts SYN-AMD-005' })).toHaveAttribute('href', '/app/accounts/deals/d5000000-0000-4000-8000-000000000005?tab=receipts');
  });

  test('the recorder sees Verify disabled with the reason on their own receipt, and the header names who acts', async ({ page }) => {
    await open(page, 'finance-deal-blocked--receipts');
    const row = receiptsTable(page).locator('tbody').filter({ hasText: 'R-2026-27-000001' });
    const verify = row.getByRole('button', { name: 'Verify receipt R-2026-27-000001' });
    await expect(verify).toBeVisible();
    await expect(verify).toHaveAttribute('aria-disabled', 'true');
    await expect(verify).toHaveAccessibleDescription('You recorded this receipt. Another Accounts person must do this step.');
    // The reason is shown in words next to the button (the row's folded "More actions" repeats it for Reject).
    const reasonId = await verify.getAttribute('aria-describedby');
    await expect(row.locator(`[id="${reasonId}"]`)).toBeVisible();
    await expect(row.locator(`[id="${reasonId}"]`)).toContainText('You recorded this receipt. Another Accounts person must do this step.');
    await expect(page.getByRole('form', { name: 'Verify R-2026-27-000001' })).toHaveCount(0);
    // Clicking the disabled button does nothing. Playwright waits for an aria-disabled button to become
    // enabled, so the click is forced: it still reaches the button, and nothing may open.
    await verify.click({ force: true });
    await expect(page.getByRole('form', { name: 'Verify R-2026-27-000001' })).toHaveCount(0);
    // With nothing this person can verify, "Record receipt" is the page's one primary action.
    await expect(page.getByRole('button', { name: 'Record receipt', exact: true })).toHaveClass(/\bbg-brand-strong\b/);
  });

  test('a second Accounts person verifies from the row; the header Next jumps to that Verify button', async ({ page }) => {
    await open(page, 'finance-deal-detail--receipts');
    const next = page.locator('[data-slot="next-step"]');
    await expect(next).toContainText('verify receipt R-2026-27-000001');
    await next.getByRole('link', { name: /Verify receipt/ }).click();
    const verify = page.getByRole('button', { name: 'Verify receipt R-2026-27-000001' });
    await expect(verify).toBeFocused();
    await expect(verify).toHaveAttribute('aria-disabled', 'false');
    // The stub action saves nothing and says so in the row.
    await verify.click();
    await expect(page.getByRole('form', { name: 'Verify R-2026-27-000001' }).getByRole('alert')).toContainText('Design preview: nothing is saved.');
  });

  test('Record receipt opens the form in a drawer; Escape closes it and focus returns to the button', async ({ page }) => {
    await open(page, 'finance-deal-detail--package');
    const dialog = await recordDrawer(page);
    await expect(dialog.getByRole('form', { name: 'Record receipt' })).toBeVisible();
    // Same field names as the inline form posted before, plus the proof file of the one step.
    for (const name of ['requestId', 'dealId', 'mode', 'amountRupees', 'receivedOn', 'payerName', 'file']) {
      await expect(dialog.locator(`[name="${name}"]`).first(), name).toBeAttached();
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('button', { name: 'Record receipt', exact: true })).toBeFocused();
  });

  test('three tabs; the old Money, Dues and Refunds addresses open Receipts, Review opens Package; closed areas are not shown', async ({ page }) => {
    await open(page, 'finance-deal-detail--money');
    const tabs = page.getByRole('navigation', { name: 'Deal sections' });
    await expect(tabs.getByRole('link')).toHaveText([/^Package/, /^Receipts/, /^Documents/]);
    await expect(page.locator('[data-slot="accounts-deal-tab"]')).toHaveAttribute('data-tab', 'receipts');
    // The old dues and refunds addresses (closed areas, 3 December 2026).
    for (const state of ['finance-deal-dues-error', 'finance-deal-refunds-empty']) {
      await open(page, state);
      await expect(page.locator('[data-slot="accounts-deal-tab"]'), state).toHaveAttribute('data-tab', 'receipts');
      await expect(page.getByRole('region', { name: 'Customer dues' }), state).toHaveCount(0);
      await expect(page.getByRole('main'), state).not.toContainText('Dues did not load');
      await expect(page.getByRole('heading', { name: 'No refunds on this deal' }), state).toHaveCount(0);
      await expect(page.getByRole('main').getByRole('link', { name: /Customer dues|Refunds/ }), state).toHaveCount(0);
    }
    await open(page, 'finance-deal-return-blocked-committed');
    await expect(page.locator('[data-slot="accounts-deal-tab"]')).toHaveAttribute('data-tab', 'package');
  });

  test('no "Not possible now" list on receipt rows', async ({ page }) => {
    await open(page, 'finance-deal-detail--receipts');
    await openReceiptDetails(page);
    await expect(page.getByRole('main')).not.toContainText('Not possible now');
    await expect(page.getByRole('main')).not.toContainText('Not possible in the current state:');
  });
});
