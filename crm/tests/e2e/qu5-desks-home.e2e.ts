import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, noHorizontalScroll, open } from './b11-helpers';

/**
 * Issues batch 5 (QU5, contract-batch5-queues.md 4.1 and 4.2), gallery part:
 * the qu5- desk and Home preview states (src/app/preview/[state]/qu5-desks-states.tsx,
 * synthetic props) on the mock `next dev` server.
 *
 *   - Desk lists: four tabs "New tasks · My tasks · Completed · All" on
 *     Purchase, Flight and Visa, every tab link naming its tab; the branch
 *     Manager gets New tasks · Completed · All (Flight for the first time) and
 *     no Take button; empty tabs say why in the new words.
 *   - Home: "New … tasks" and "My … tasks" rows per desk, each opening its
 *     tab; the two Purchase money rows say "Your" and open My tasks on their
 *     chip; "Booking changed, review"; the Notices row is last and never the
 *     primary button.
 *   - axe at 1440 and 390, one h1, no sideways scroll at 390 and 200 % zoom;
 *     the rows stack on a phone.
 *
 * The database side (the split counts) is tests/db/qu5-work-counts.test.ts.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const LISTS = [
  'qu5-purchase-queue-completed',
  'qu5-purchase-queue-completed-empty',
  'qu5-purchase-queue-new-empty',
  'qu5-purchase-queue-manager',
  'qu5-flight-queue-completed',
  'qu5-flight-queue-manager',
  'qu5-visa-queue-completed',
  'qu5-visa-queue-manager',
];
const HOMES = ['qu5-home-purchase', 'qu5-home-flight', 'qu5-home-visa', 'qu5-home-only-notices'];

accessibilitySuite('QU5 desk lists and Home: accessibility', [...LISTS, ...HOMES]);

const filters = (page: Page, desk: 'Purchase' | 'Flight' | 'Visa and passport') => page.getByRole('navigation', { name: `${desk} task filters` });
const needs = (page: Page) => page.getByRole('region', { name: 'What needs you', exact: true });

test.describe('QU5 desk lists: four tabs', () => {
  for (const [state, desk, base] of [
    ['qu5-purchase-queue-completed', 'Purchase', '/app/purchase'],
    ['qu5-flight-queue-completed', 'Flight', '/app/flight'],
    ['qu5-visa-queue-completed', 'Visa and passport', '/app/visa'],
  ] as const) {
    test(`${desk}: New tasks · My tasks · Completed · All, each link naming its tab; Completed is current`, async ({ page }) => {
      await open(page, state);
      const tabs = filters(page, desk);
      await expect(tabs.getByRole('link')).toHaveCount(4);
      await expect(tabs.getByRole('link')).toHaveText([/^New tasks/, /^My tasks/, /^Completed/, /^All/]);
      await expect(tabs.getByRole('link', { name: /^New tasks/ })).toHaveAttribute('href', `${base}?show=not_taken`);
      await expect(tabs.getByRole('link', { name: /^My tasks/ })).toHaveAttribute('href', `${base}?show=mine`);
      await expect(tabs.getByRole('link', { name: /^Completed/ })).toHaveAttribute('href', `${base}?show=completed`);
      await expect(tabs.getByRole('link', { name: /^All/ })).toHaveAttribute('href', `${base}?show=all`);
      await expect(tabs.getByRole('link', { name: /^Completed/ })).toHaveAttribute('aria-current', 'page');
      await expect(tabs.getByRole('link', { name: /^Completed/ })).toContainText('1');
      await expect(page.locator('main')).not.toContainText(/\bNot taken ·|· Mine ·/);
    });
  }

  test('Purchase: the "Confirmed" chip left the chip row (it is the Completed tab now)', async ({ page }) => {
    await open(page, 'qu5-purchase-queue-completed');
    await expect(page.locator('a[href*="chip=confirmed"]')).toHaveCount(0);
  });

  test('Visa: the "Completed" chip left the chip row', async ({ page }) => {
    await open(page, 'qu5-visa-queue-completed');
    await expect(page.locator('a[href*="only=completed"]')).toHaveCount(0);
  });

  test('keyboard: the four tab links are reachable in order', async ({ page }) => {
    await open(page, 'qu5-flight-queue-completed');
    const tabs = filters(page, 'Flight');
    await tabs.getByRole('link', { name: /^New tasks/ }).focus();
    for (const name of [/^My tasks/, /^Completed/, /^All/]) {
      await page.keyboard.press('Tab');
      await expect(tabs.getByRole('link', { name })).toBeFocused();
    }
  });
});

test.describe('QU5 desk lists: the branch Manager', () => {
  for (const [state, desk, base] of [
    ['qu5-purchase-queue-manager', 'Purchase', '/app/purchase'],
    ['qu5-flight-queue-manager', 'Flight', '/app/flight'],
    ['qu5-visa-queue-manager', 'Visa and passport', '/app/visa'],
  ] as const) {
    test(`${desk}: New tasks · Completed · All, starting on All; no My tasks and no Take`, async ({ page }) => {
      await open(page, state);
      const tabs = filters(page, desk);
      await expect(tabs.getByRole('link')).toHaveText([/^New tasks/, /^Completed/, /^All/]);
      await expect(tabs.getByRole('link', { name: /^All/ })).toHaveAttribute('aria-current', 'page');
      await expect(tabs.getByRole('link', { name: /^All/ })).toHaveAttribute('href', `${base}?show=all`);
      await expect(tabs.getByRole('link', { name: /^My tasks/ })).toHaveCount(0);
      await expect(page.locator('main').getByRole('button', { name: /^Take/ })).toHaveCount(0);
      await expect(page.locator('main').getByRole('link', { name: /^Take\b/ })).toHaveCount(0);
    });
  }
});

test.describe('QU5 desk lists: empty tabs say why', () => {
  test('Completed with nothing finished', async ({ page }) => {
    await open(page, 'qu5-purchase-queue-completed-empty');
    await expect(page.locator('main').getByRole('status')).toContainText('Nothing completed yet');
  });

  test('New tasks with everything taken', async ({ page }) => {
    await open(page, 'qu5-purchase-queue-new-empty');
    await expect(page.locator('main').getByRole('status')).toContainText('No new tasks');
  });
});

test.describe('QU5 Home rows', () => {
  test('Purchase: New and My Purchase tasks open their tabs; the money rows say "Your" and open their chip; Notices is last', async ({ page }) => {
    await open(page, 'qu5-home-purchase');
    const region = needs(page);
    const labels = region.locator('tbody tr td:first-child');
    await expect(labels).toContainText([
      'New Purchase tasks',
      'My Purchase tasks',
      'Your hotel tasks waiting for package approval',
      'Your costs waiting for the Manager',
      'Notices',
    ]);
    await expect(region.getByRole('link', { name: /^Open 2 tasks\W+New Purchase tasks$/ })).toHaveAttribute('href', '/app/purchase?show=not_taken');
    await expect(region.getByRole('link', { name: /^Open 3 tasks\W+My Purchase tasks$/ })).toHaveAttribute('href', '/app/purchase?show=mine');
    await expect(region.getByRole('link', { name: /Your hotel tasks waiting for package approval$/ })).toHaveAttribute('href', '/app/purchase?show=mine&chip=goahead');
    await expect(region.getByRole('link', { name: /Your costs waiting for the Manager$/ })).toHaveAttribute('href', '/app/purchase?show=mine&chip=budget');
    // "Purchase tasks not taken yet" would repeat New Purchase tasks: not shown.
    await expect(region).not.toContainText('not taken yet');
    await expect(region).not.toContainText('to take or finish');
    // The Notices row: last, "Open 3 notices", never the page's primary button.
    await expect(region.locator('tbody tr').last()).toContainText('Notices');
    await expect(region.getByRole('link', { name: /^Open 3 notices\W+Notices$/ })).toHaveAttribute('href', '/app/notices');
    const primary = page.locator('[data-slot="home-primary"]');
    await expect(primary).toHaveCount(1);
    await expect(primary).toHaveAttribute('href', '/app/purchase?show=not_taken');
    // The header counts the work lists only.
    await expect(page.locator('main')).toContainText('4 lists have work waiting for you.');
  });

  test('Flight: New and My Flight tasks; "Booking changed, review"', async ({ page }) => {
    await open(page, 'qu5-home-flight');
    const region = needs(page);
    await expect(region.getByRole('link', { name: /^Open 2 tasks\W+New Flight tasks$/ })).toHaveAttribute('href', '/app/flight?show=not_taken');
    await expect(region.getByRole('link', { name: /^Open 1 task\W+My Flight tasks$/ })).toHaveAttribute('href', '/app/flight?show=mine');
    await expect(region).toContainText('Booking changed, review');
  });

  test('Visa: New and My Visa and passport tasks replace the one Visa row', async ({ page }) => {
    await open(page, 'qu5-home-visa');
    const region = needs(page);
    await expect(region.getByRole('link', { name: /^Open 1 task\W+New Visa and passport tasks$/ })).toHaveAttribute('href', '/app/visa?show=not_taken');
    await expect(region.getByRole('link', { name: /^Open 2 tasks\W+My Visa and passport tasks$/ })).toHaveAttribute('href', '/app/visa?show=mine');
    await expect(region).not.toContainText('to take or finish');
  });

  test('only notices waiting: the header says nothing needs you; the Notices row is not the primary button', async ({ page }) => {
    await open(page, 'qu5-home-only-notices');
    await expect(page.locator('main')).toContainText('Nothing needs you right now.');
    const primary = page.locator('[data-slot="home-primary"]');
    await expect(primary).toHaveCount(1);
    await expect(primary).not.toHaveAttribute('href', '/app/notices');
    await expect(needs(page).getByRole('link', { name: /^Open 4 notices/ })).toHaveAttribute('href', '/app/notices');
  });

  test('phone width: the rows stack, nothing scrolls sideways, every row button is at least 24 px tall (WCAG 2.5.8)', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    for (const state of HOMES) {
      await open(page, state);
      await noHorizontalScroll(page, state);
      for (const button of await needs(page).getByRole('link').all()) {
        const box = await button.boundingBox();
        expect(box?.height ?? 0, state).toBeGreaterThanOrEqual(24);
      }
    }
  });
});
