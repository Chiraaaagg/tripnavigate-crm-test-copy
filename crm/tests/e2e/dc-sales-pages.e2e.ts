import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { brandEmphasis, primaryActions } from '../helpers/primary-actions';

/**
 * Declutter DC1 (3 December 2026): Home, the Leads list, the Lead page and the
 * Deals list after the declutter, through the design preview states
 * (synthetic props). One file for the declutter's Sales pages: the Deal page
 * checks (agent S2) belong in their own describe block below these.
 *
 * Checked here: just the title on each list (no line under it, no freshness
 * line, no row Details), chips "All" / "Mine", the Lead page as one view with
 * no quotation action, Home rows with short names and no hidden areas, one
 * primary action per page, keyboard order, 200% zoom, phone width, reduced
 * motion and axe.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const STATES = ['home-sales', 'home-accounts', 'home-manager', 'home-nothing', 'p6-leads-sales', 'p6-lead-sales', 'p6-lead-raw-status-stale', 'deals-mixed'];

async function open(page: Page, state: string) {
  const response = await page.goto(`/preview/${state}`, { waitUntil: 'networkidle' });
  expect(response?.status(), state).toBe(200);
}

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

const main = (page: Page) => page.getByRole('main');
const needs = (page: Page) => page.getByRole('region', { name: 'What needs you', exact: true });

test.describe('DC1 Sales pages: accessibility', () => {
  for (const state of STATES) {
    test(`axe clean at 1440, 375 and 200% zoom, one h1, no sideways scroll, reduced motion: ${state}`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, state);
      expect(await axe(page)).toEqual([]);
      expect(await page.getByRole('heading', { level: 1 }).count()).toBe(1);

      await page.setViewportSize({ width: 375, height: 812 });
      await open(page, state);
      await noHorizontalScroll(page);
      expect(await axe(page)).toEqual([]);

      await page.setViewportSize({ width: 640, height: 900 });
      await open(page, state);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await noHorizontalScroll(page);
      expect(await axe(page)).toEqual([]);

      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, state);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    });
  }
});

test.describe('DC1 Home', () => {
  test('short row names, no "(your deals)" and no hidden areas; the header counts lists', async ({ page }) => {
    await open(page, 'home-sales');
    await expect(page.locator('main header')).toContainText('2 lists have work waiting for you.');
    await expect(needs(page).locator('tbody tr td:first-child')).toHaveText(['Booking drafts to finish', 'Returned by Accounts']);
    await expect(main(page)).not.toContainText('(your deals');
    await expect(main(page)).not.toContainText(/quotation/i);
    await expect(page.getByText('What this CRM does not do yet')).toHaveCount(0);
    await open(page, 'home-accounts');
    await expect(needs(page).locator('tbody tr td:first-child')).toHaveText(['Packages to approve', 'Customer payments to check', 'Receipts left unchecked']);
    await expect(main(page)).not.toContainText('Department costs');
    for (const href of await main(page).getByRole('link').evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''))) {
      expect(href).not.toMatch(/^\/app\/(quotations|itineraries|accounts\/(go-ahead|supplier-payments|funding|expenses|dues))/);
    }
  });

  test('one primary: the first waiting row; the header has no button while work waits; keyboard reaches it first in the table', async ({ page }) => {
    await open(page, 'home-manager');
    expect(await brandEmphasis(main(page))).toHaveLength(1);
    expect(await primaryActions(main(page))).toEqual([expect.stringMatching(/^Open 5 drafts/)]);
    await expect(page.locator('main header').getByRole('link')).toHaveCount(0);
    const first = needs(page).locator('tbody').getByRole('link').first();
    await expect(first).toHaveAttribute('data-slot', 'home-primary');
    await first.focus();
    await page.keyboard.press('Tab');
    await expect(needs(page).locator('tbody').getByRole('link').nth(1)).toBeFocused();
  });

  test('nothing waiting: the header button is the one primary', async ({ page }) => {
    await open(page, 'home-nothing');
    await expect(page.locator('main header')).toContainText('Nothing needs you right now.');
    expect(await primaryActions(main(page))).toEqual(['Go to deals']);
  });
});

test.describe('DC1 Leads list and Lead page', () => {
  test('Leads list: just the title, chips "All" / "Mine", no Details column, no tag icons, plain status words', async ({ page }) => {
    await open(page, 'p6-leads-sales');
    await expect(page.locator('[data-slot="page-header"]')).toHaveText('Leads');
    await expect(main(page).locator('[data-slot="freshness"]')).toHaveCount(0);
    const chips = main(page).getByRole('navigation', { name: 'Filter leads' }).getByRole('link');
    await expect(chips.nth(0)).toContainText(/^All/);
    await expect(chips.nth(1)).toContainText(/^Mine/);
    const table = page.getByRole('table', { name: '1–2 of 2 leads' });
    await expect(table.getByRole('columnheader')).toHaveText(['Customer and trip', 'Status', 'Source', 'Owner', 'Branch', 'Created']);
    await expect(table.locator('summary')).toHaveCount(0);
    await expect(table).toContainText('Status not recognised (Bitrix code NEW)');
  });

  test('Lead page: one view, "Next:" naming nobody, no New quotation, no Details fold, Overview rows; Back to leads by keyboard', async ({ page }) => {
    await open(page, 'p6-lead-sales');
    await expect(main(page).locator('[data-slot="next-step"]')).toHaveText('Next: follow up in Bitrix');
    await expect(main(page).getByRole('navigation', { name: 'Lead sections' })).toHaveCount(0);
    await expect(main(page).getByRole('link', { name: 'New quotation' })).toHaveCount(0);
    await expect(main(page).locator('details')).toHaveCount(0);
    await expect(main(page).locator('[data-slot="summary-list"] dt')).toHaveText(['Source', 'Created', 'Branch', 'Bitrix lead']);
    expect(await primaryActions(main(page))).toEqual([]);
    const back = page.getByRole('link', { name: 'Back to leads' });
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      if (await back.evaluate((el) => el === document.activeElement)) break;
    }
    await expect(back).toBeFocused();
    expect(await back.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
  });

  test('a stale Lead keeps its late notice', async ({ page }) => {
    await open(page, 'p6-lead-raw-status-stale');
    await expect(main(page).getByRole('note')).toContainText('Not updated from Bitrix for over a day.');
  });
});

test.describe('DC1 Deals list', () => {
  test('just the title, no freshness or "Live updates" words, chips "All" / "Mine", no Details column, stage code in the cell', async ({ page }) => {
    await open(page, 'deals-mixed');
    await expect(page.locator('[data-slot="page-header"]').getByRole('heading', { level: 1 })).toHaveText('Deals');
    await expect(page.locator('[data-slot="page-header"]')).not.toContainText('Deals from Bitrix');
    await expect(main(page).locator('[data-slot="freshness"]')).toHaveCount(0);
    await expect(page.getByText(/Live updates/)).toBeHidden();
    const chips = main(page).getByRole('navigation', { name: 'Filter deals' });
    await expect(chips.getByRole('link', { name: /^All \(107\)/ })).toHaveAttribute('aria-current', 'page');
    await expect(chips.getByRole('link', { name: /^Mine \(12\)/ })).toHaveAttribute('href', '/app/deals?filter=owned');
    const table = page.getByRole('table', { name: '1–5 of 107 deals' });
    await expect(table.getByRole('columnheader')).toHaveText(['Reference', 'Customer and trip', 'Stage', 'Owner']);
    await expect(table.locator('summary')).toHaveCount(0);
    await expect(table).toContainText('Stage not recognised (Bitrix code C1:UC_SYN7)');
  });
});

// ---------------------------------------------------------------------------
// Deal page (agent S2): header, Overview, Services, Money and Documents after the declutter.
// ---------------------------------------------------------------------------

const DEAL_STATES = [
  'ws-deal-sales',
  'ws-deal-sales-money',
  'ws-deal-sales-documents',
  'ws-deal-sales-services-approval',
  'ws-deal-state-quotation-accepted',
  'ws-deal-error-receipts',
  'ws-deal-purchase',
];

test.describe('DC1 Deal page: accessibility', () => {
  for (const state of DEAL_STATES) {
    test(`axe clean at 1440, 375 and 200% zoom, one h1, no sideways scroll, reduced motion: ${state}`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, state);
      expect(await axe(page)).toEqual([]);
      expect(await page.getByRole('heading', { level: 1 }).count()).toBe(1);

      await page.setViewportSize({ width: 375, height: 812 });
      await open(page, state);
      await noHorizontalScroll(page);
      expect(await axe(page)).toEqual([]);

      await page.setViewportSize({ width: 640, height: 900 });
      await open(page, state);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await noHorizontalScroll(page);
      expect(await axe(page)).toEqual([]);

      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, state);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    });
  }
});

test.describe('DC1 Deal page', () => {
  const header = (page: Page) => page.locator('[data-slot="deal-header"]');

  test('header: one primary, a "Next:" sentence naming nobody, no stage, From lead, Details, hint or live line', async ({ page }) => {
    await open(page, 'ws-deal-sales');
    expect(await primaryActions(main(page))).toEqual(['Continue booking']);
    await expect(header(page).locator('[data-slot="deal-next"]')).toHaveText(/^Next: [A-Z].*\.$/);
    // The live refresh stays mounted inside a hidden wrapper, so its words are in textContent; check
    // the text a person sees or hears (innerText skips the hidden wrapper) and that the wrapper is hidden.
    await expect.poll(() => header(page).innerText()).not.toMatch(/· You|Stage|From lead|Details|Starts the booking form|Live updates/);
    await expect(header(page).locator('details')).toHaveCount(0);
    await expect(header(page).locator('[data-slot="deal-live"]')).toHaveCount(1);
    await expect(header(page).locator('[data-slot="deal-live"]')).toBeHidden();
    await expect(header(page).getByText(/Live updates/)).toBeHidden();
    await expect(header(page).getByRole('status')).toHaveCount(0);
  });

  test('an accepted quotation reads "Not started" with "Start booking"; no quotation anywhere', async ({ page }) => {
    await open(page, 'ws-deal-state-quotation-accepted');
    await expect(header(page).locator('[data-slot="status-badge"]').filter({ hasText: 'Not started' })).toHaveCount(1);
    await expect(header(page).locator('[data-slot="deal-primary"]').getByRole('button', { name: 'Start booking', exact: true })).toBeVisible();
    await expect(main(page)).not.toContainText(/quotation/i);
  });

  test('Overview: one Bitrix row with the Deal number, stage and "from lead"; Team names no colleague', async ({ page }) => {
    await open(page, 'ws-deal-sales');
    const overview = page.getByRole('region', { name: 'Overview' });
    const bitrix = overview.locator('[data-slot="overview-bitrix"]');
    await expect(bitrix).toContainText('Deal #905102');
    await expect(bitrix.getByRole('link', { name: 'BXL-700601' })).toBeVisible();
    await expect(overview.locator('details')).toHaveCount(0);
    await expect(overview.getByRole('listitem').filter({ hasText: /^Purchase: / })).toHaveText(['Purchase: a colleague']);
  });

  test('keyboard: back link, the primary, the tabs, then the Overview links in reading order', async ({ page }) => {
    await open(page, 'ws-deal-sales');
    await main(page).getByRole('link', { name: 'Back to deals' }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Continue booking' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('navigation', { name: 'Deal sections' }).getByRole('link', { name: 'Overview' })).toBeFocused();
    const lead = page.locator('[data-slot="overview-bitrix"]').getByRole('link', { name: 'BXL-700601' });
    for (let i = 0; i < 20; i++) {
      await page.keyboard.press('Tab');
      if (await lead.evaluate((el) => el === document.activeElement)) break;
    }
    await expect(lead).toBeFocused();
    expect(await lead.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
  });

  test('Services: "With:" lines, no "Next step"; "Package approval" only while Accounts has not approved', async ({ page }) => {
    await open(page, 'ws-deal-sales-services-approval');
    const services = page.getByRole('region', { name: 'Services sold' });
    await expect(services.getByRole('term').filter({ hasText: /^With$/ }).first()).toBeVisible();
    await expect(services).not.toContainText('Next step');
    await expect(services.locator('[data-slot="status-badge"]').filter({ hasText: 'Waiting for package approval' }).first()).toBeVisible();
    await open(page, 'ws-deal-sales-services-full');
    await expect(page.getByRole('region', { name: 'Services sold' })).not.toContainText('Package approval');
  });

  test('Money: Booking, Payments and receipts checked by Accounts, no proof files; the failed read says so', async ({ page }) => {
    await open(page, 'ws-deal-sales-money');
    const money = page.getByRole('region', { name: 'Money', exact: true });
    await expect(money.getByRole('heading', { level: 3 })).toHaveText(['Booking', 'Payments', 'Receipts checked by Accounts']);
    const receipts = page.getByRole('region', { name: 'Receipts checked by Accounts' });
    await expect(receipts.getByRole('listitem')).toHaveCount(2);
    await expect(receipts.getByRole('link')).toHaveCount(0);
    await expect(money).not.toContainText(/Deal value|margin|Customer dues|Refund|Tally|proof/i);
    // "Tell Accounts about a payment" is secondary: the header's action stays the one primary.
    expect(await primaryActions(main(page))).toEqual(['Continue booking']);
    await open(page, 'ws-deal-error-receipts');
    await expect(page.getByRole('region', { name: 'Receipts checked by Accounts' }).getByRole('status')).toHaveText(
      'Receipts could not be loaded. Nothing was changed. Reload the page to try again.',
    );
  });

  test('Purchase: no Money tab and no receipt or amount, in the page or its source', async ({ page }) => {
    for (const state of ['ws-deal-purchase', 'ws-deal-purchase-money']) {
      await open(page, state);
      await expect(page.getByRole('navigation', { name: 'Deal sections' }).getByRole('link', { name: 'Money' }), state).toHaveCount(0);
      await expect(main(page), state).not.toContainText(/receipt|₹/i);
      const html = await (await page.request.get(`/preview/${state}`)).text();
      expect(html, state).not.toMatch(/₹|RCPT-|Receipts checked by Accounts/);
    }
  });

  test('Documents: hotel voucher and e-ticket listed; no quotation or itinerary file', async ({ page }) => {
    await open(page, 'ws-deal-sales-documents');
    const docs = page.getByRole('region', { name: 'Documents' });
    await expect(docs).toContainText('Purchase file · Hotel voucher');
    await expect(docs).toContainText('Flight file · E-ticket');
    await expect(docs).not.toContainText(/quotation|itinerar/i);
  });
});
