import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { pageReady } from '../helpers/page-ready';

/**
 * Payment approval (contract batch 3, section 8.3): Accounts · Supplier
 * payments through the design-preview gallery (pa-accounts- states in
 * src/app/preview/[state]/pa-accounts-states.tsx). Synthetic props and
 * stand-in actions, no Supabase: not evidence of a real journey (the
 * database rules are the pa- tests under tests/db).
 */

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const STATES = [
  'pa-accounts-to-pay',
  'pa-accounts-to-pay-ticked',
  'pa-accounts-to-pay-empty',
  'pa-accounts-to-pay-no-match',
  'pa-accounts-to-pay-recorded',
  'pa-accounts-record-one',
  'pa-accounts-record-bulk',
  'pa-accounts-record-bulk-error',
  'pa-accounts-paid',
  'pa-accounts-paid-empty',
];

async function open(page: Page, state: string) {
  await page.goto(`/preview/${state}`);
  await expect(page.locator('h1')).toHaveCount(1);
  await pageReady(page);
}

async function settled(page: Page) {
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
}

async function axe(page: Page): Promise<string[]> {
  await settled(page);
  const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

async function noSidewaysScroll(page: Page, label: string) {
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(sw, `sideways scroll ${label}`).toBeLessThanOrEqual(cw);
}

/** Visible controls that stick out of the viewport (clipped at 200 % zoom). */
async function clippedControls(page: Page, scope: string): Promise<string[]> {
  return page.evaluate((root) => {
    const width = document.documentElement.clientWidth;
    return [...document.querySelectorAll<HTMLElement>(`${root} button, ${root} a, ${root} input, ${root} select, ${root} textarea, ${root} summary`)]
      .filter((el) => el.offsetParent !== null)
      .filter((el) => {
        for (let p = el.parentElement; p; p = p.parentElement) {
          const o = getComputedStyle(p).overflowX;
          if ((o === 'auto' || o === 'scroll') && p.scrollWidth > p.clientWidth) return false;
        }
        return true;
      })
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.right > width + 1 || r.left < -1);
      })
      .map((el) => `${el.tagName.toLowerCase()}: ${(el.textContent ?? '').trim().slice(0, 40)}`);
  }, scope);
}

/** A paid date two days back (the field refuses a future date in India time). */
function pastDay(): string {
  const d = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

const tick = (page: Page, refNo: string) => page.getByRole('checkbox', { name: `Select ${refNo}` });

test.describe('Supplier payments: every state is accessible at 1280 px, 360 px and 200 % zoom', () => {
  for (const state of STATES) {
    test(`axe clean, one h1, no sideways scroll, nothing clipped: ${state}`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setViewportSize({ width: 1280, height: 900 });
      await open(page, state);
      expect(await axe(page), `${state} at 1280`).toEqual([]);
      await page.setViewportSize({ width: 360, height: 800 });
      await open(page, state);
      await noSidewaysScroll(page, `${state} at 360`);
      expect(await axe(page), `${state} at 360`).toEqual([]);
      await page.setViewportSize({ width: 640, height: 900 });
      await open(page, state);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await noSidewaysScroll(page, `${state} at 200 %`);
      const dialogOpen = (await page.getByRole('dialog').count()) > 0;
      expect(await clippedControls(page, dialogOpen ? '[role="dialog"]' : 'main'), `${state} at 200 %`).toEqual([]);
    });
  }
});

test.describe('To pay', () => {
  test('header, tabs, the download link and the bank warning', async ({ page }) => {
    await open(page, 'pa-accounts-to-pay');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Supplier payments');
    const tabs = page.getByRole('navigation', { name: 'Supplier payment lists' });
    await expect(tabs.getByRole('link', { name: /^To pay/ })).toHaveAttribute('aria-current', 'page');
    await expect(tabs.getByRole('link', { name: 'Paid' })).toHaveAttribute('href', '/app/accounts/supplier-payments?tab=paid');
    const download = page.getByRole('link', { name: 'Download for Excel' });
    await expect(download).toHaveAttribute('href', '/app/accounts/supplier-payments/export');
    await expect(download).toHaveAccessibleDescription('A CSV file that opens in Excel. Suppliers whose bank details are not checked, and requests that cannot be paid now, are left out.');
    await expect(page.locator('#bank-to-check')).toContainText('1 supplier has bank details to check.');
  });

  test('a row without checked bank details cannot be ticked or recorded; the reason is read out', async ({ page }) => {
    await open(page, 'pa-accounts-to-pay');
    const toCheck = tick(page, 'SP-2026-900013');
    await expect(toCheck).toHaveAttribute('aria-disabled', 'true');
    await expect(toCheck).toHaveAccessibleDescription(/Check bank details/);
    // force: Playwright will not click an aria-disabled control; a pointer or keyboard user still can, and nothing ticks.
    await toCheck.click({ force: true });
    await expect(toCheck).not.toBeChecked();
    const none = tick(page, 'SP-2026-900014');
    await expect(none).toHaveAccessibleDescription('Purchase adds them on the supplier page.');
    await expect(page.getByRole('link', { name: /^Check bank details/ })).toHaveAttribute('href', /\/app\/purchase\/suppliers\/[0-9a-f-]{36}\?tab=details#bank-details$/);
  });

  test('Record payments waits for a tick, then names the count', async ({ page }) => {
    await open(page, 'pa-accounts-to-pay');
    const record = page.getByRole('button', { name: 'Record payments' });
    await expect(record).toHaveAttribute('aria-disabled', 'true');
    // force: Playwright will not click an aria-disabled button; a press opens nothing.
    await record.click({ force: true });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await tick(page, 'SP-2026-900011').check();
    await tick(page, 'SP-2026-900012').check();
    const recordTwo = page.getByRole('button', { name: 'Record 2 payments' });
    await expect(recordTwo).not.toHaveAttribute('aria-disabled', 'true');
    await recordTwo.click();
    const dialog = page.getByRole('dialog', { name: 'Record 2 payments' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Record only what has already left the bank. The amount is the approved amount.');
    await dialog.getByRole('button', { name: 'Go back' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(recordTwo).toBeFocused();
  });

  test('search filters the loaded rows by Deal, request or supplier', async ({ page }) => {
    await open(page, 'pa-accounts-to-pay');
    const search = page.getByRole('searchbox', { name: 'Search' });
    await search.fill('desert');
    await expect(tick(page, 'SP-2026-900012')).toBeVisible();
    await expect(tick(page, 'SP-2026-900011')).toHaveCount(0);
    await search.fill('sp-2026-900011');
    await expect(tick(page, 'SP-2026-900011')).toBeVisible();
    await search.fill('nothing like this');
    await expect(page.getByRole('main')).toContainText('No payment matches your search.');
  });

  test('empty: Nothing to pay', async ({ page }) => {
    await open(page, 'pa-accounts-to-pay-empty');
    await expect(page.getByRole('main')).toContainText('Nothing to pay');
    await expect(page.getByRole('main')).toContainText('Payments approved by the branch Manager appear here.');
    await expect(page.getByRole('table')).toHaveCount(0);
  });
});

test.describe('Record payments dialog', () => {
  test('one payment: the approved amount is fixed; the client checks date, mode and reference first', async ({ page }) => {
    await open(page, 'pa-accounts-record-one');
    const dialog = page.getByRole('dialog', { name: 'Record payment' });
    await expect(dialog).toBeVisible();
    const row = dialog.getByRole('group', { name: /^SP-2026-900011/ });
    await expect(row.getByLabel('Amount')).toHaveAttribute('readonly', '');
    await expect(row.getByLabel('Amount')).toHaveValue('₹45,000.00');
    await dialog.getByRole('button', { name: 'Record payment' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Nothing was recorded. Fix the row and try again.');
    await expect(row.getByLabel('Paid on')).toBeFocused();
    await row.getByLabel('Paid on').fill(pastDay());
    await row.getByLabel('Paid by').selectOption('upi');
    await row.getByLabel('Bank reference').fill('SYNUPI9001');
    await dialog.getByRole('button', { name: 'Record payment' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: 'Payment recorded.' })).toBeVisible();
  });

  test('bulk: "Apply to all rows" fills date and mode; a refused row saves nothing, keeps the values and takes the focus', async ({ page }) => {
    await open(page, 'pa-accounts-record-bulk');
    const dialog = page.getByRole('dialog', { name: 'Record 2 payments' });
    await expect(dialog).toBeVisible();
    const helper = dialog.getByRole('group', { name: 'Apply to all rows' });
    await helper.getByLabel('Paid on').fill(pastDay());
    await helper.getByLabel('Paid by').selectOption('bank_transfer');
    await helper.getByRole('button', { name: 'Apply to all rows' }).click();
    const first = dialog.getByRole('group', { name: /^SP-2026-900011/ });
    const second = dialog.getByRole('group', { name: /^SP-2026-900012/ });
    await expect(first.getByLabel('Paid on')).toHaveValue(pastDay());
    await expect(second.getByLabel('Paid by')).toHaveValue('bank_transfer');
    await first.getByLabel('Bank reference').fill('SYNUTR000911');
    await second.getByLabel('Bank reference').fill('SYNUTR000912');
    await dialog.getByRole('button', { name: 'Record 2 payments' }).click();
    // The stand-in refuses row 2: nothing is saved, the message names the row and its request.
    await expect(dialog.getByRole('alert')).toContainText('Row 2 (SP-2026-900012):');
    await expect(dialog.getByRole('alert')).toContainText('Nothing was recorded. Fix the row and try again.');
    await expect(second.getByLabel('Bank reference')).toBeFocused();
    await expect(second.getByLabel('Bank reference')).toHaveAttribute('aria-invalid', 'true');
    await expect(first.getByLabel('Bank reference')).toHaveValue('SYNUTR000911');
    await expect(second.getByLabel('Bank reference')).toHaveValue('SYNUTR000912');
  });

  test('the refused-row state links the message to the field', async ({ page }) => {
    await open(page, 'pa-accounts-record-bulk-error');
    const dialog = page.getByRole('dialog', { name: 'Record 2 payments' });
    const link = dialog.getByRole('link', { name: /^Row 2 \(SP-2026-900012\): Enter the bank reference/ });
    await expect(link).toBeVisible();
    await link.click();
    await expect(dialog.getByRole('group', { name: /^SP-2026-900012/ }).getByLabel('Bank reference')).toBeFocused();
  });
});

test.describe('Paid', () => {
  test('the recorded payments, proof link or None, and "Cancel this entry" with a reason', async ({ page }) => {
    await open(page, 'pa-accounts-paid');
    const main = page.getByRole('main');
    await expect(main).toContainText('Payments recorded in the last 90 days.');
    await expect(main.getByRole('link', { name: /^Proof file/ }).first()).toHaveAttribute('href', /^\/app\/purchase\/files\/payment-made\/[0-9a-f-]{36}$/);
    await expect(main).toContainText('None');
    await main.getByRole('button', { name: /^Cancel this entry/ }).first().click();
    // The shared confirm dialog (ConfirmChange) is an alert dialog.
    const dialog = page.getByRole('alertdialog', { name: 'Cancel this recorded payment?' });
    await expect(dialog).toContainText('Use this only when the payment was recorded by mistake. The request goes back to To pay.');
    await expect(dialog.getByLabel('Reason')).toBeVisible();
  });

  test('empty: No payment recorded in the last 90 days', async ({ page }) => {
    await open(page, 'pa-accounts-paid-empty');
    await expect(page.getByRole('main')).toContainText('No payment recorded in the last 90 days.');
  });
});

test('money fence: no selling price, margin or customer amount on any state', async ({ page }) => {
  for (const state of STATES) {
    await open(page, state);
    const text = (await page.getByRole('main').innerText()).toLowerCase();
    for (const word of ['selling', 'margin', 'customer paid', 'customer money', 'xlsx']) expect(text, `${state}: ${word}`).not.toContain(word);
  }
});
