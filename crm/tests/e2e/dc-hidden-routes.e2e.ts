import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { isHiddenAddress } from '../../src/app/app/hidden-areas';
import { CLOSED_PAGES } from './dc-hidden-support';
import { waitForHydration } from './hydration';

/**
 * Declutter DC0 (build contract section 2), gallery part: runs on the mock
 * `next dev` server (no Supabase stack, nobody signed in).
 *
 *   - The staff frame gallery (/preview/ui-gallery/menu) shows the new menu for
 *     each synthetic person and no link on the page leads to a closed address.
 *   - Every closed page address, signed out, still goes to the sign-in page
 *     with the address kept (the gate never changes the sign-in redirect).
 *
 * The signed-in walk of every closed address for every role, with the
 * "Page not found" content, and the crawl of each role's pages for links to
 * closed addresses, need the real stack: tests/e2e/dc-hidden-routes.real.e2e.ts.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const MENU = '/preview/ui-gallery/menu';

async function openMenu(page: Page, person: string) {
  const response = await page.goto(`${MENU}?person=${person}&counts=known`, { waitUntil: 'networkidle' });
  expect(response?.status(), person).toBe(200);
  await waitForHydration(page);
}

async function hrefsOn(page: Page): Promise<string[]> {
  return page.locator('a[href]').evaluateAll((links) => links.map((a) => a.getAttribute('href') ?? ''));
}

const mainNav = (page: Page) => page.getByRole('navigation', { name: 'Main' });

test.describe('DC0 hidden areas: menu gallery', () => {
  test('the closed-address list matches the shared list', () => {
    for (const path of CLOSED_PAGES) expect(isHiddenAddress(path), path).toBe(true);
  });

  for (const person of ['accounts', 'admin-accounts', 'manager', 'four-roles', 'purchase']) {
    test(`${person}: no link on the page leads to a closed address`, async ({ page }) => {
      await openMenu(page, person);
      const hrefs = await hrefsOn(page);
      expect(hrefs.length, person).toBeGreaterThan(0);
      expect(hrefs.filter((h) => isHiddenAddress(h)), person).toEqual([]);
      for (const removed of ['Quotations', 'Dues', 'Money in', 'Money out', 'Records and Tally', 'Payment requests', 'Rate contracts', 'Cash and bank']) {
        await expect(mainNav(page).getByRole('link', { name: removed, exact: true }), `${person}: ${removed}`).toHaveCount(0);
      }
    });
  }

  test('Accounts: Packages to approve and Customer payments', async ({ page }) => {
    await openMenu(page, 'accounts');
    const nav = mainNav(page);
    await expect(nav.getByRole('link', { name: /Packages to approve/ })).toHaveAttribute('href', '/app/accounts');
    await expect(nav.getByRole('link', { name: /Customer payments/ })).toHaveAttribute('href', '/app/accounts/claims');
  });

  test('Manager: Approvals, Leads, Deals and the four desks', async ({ page }) => {
    await openMenu(page, 'manager');
    const nav = mainNav(page);
    for (const name of [/Approvals/, /Leads/, /Deals/, /Purchase tasks/, /Flight tasks/, /Visa and passport tasks/, /Suppliers/]) {
      await expect(nav.getByRole('link', { name }).first(), String(name)).toBeVisible();
    }
  });
});

test.describe('DC0 hidden areas: signed out', () => {
  test('every closed page address goes to the sign-in page with the address kept', async ({ page }) => {
    for (const path of CLOSED_PAGES) {
      const response = await page.goto(path);
      expect(response?.status(), path).toBe(200);
      await expect(page, path).toHaveURL(new RegExp(`/sign-in\\?next=${encodeURIComponent(path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
    }
  });

  // Contract 2.1 (review 2, G3): the Deal's customer document print view is closed by its own gate
  // (assertAreaOpen('customer_documents')); signed out it still goes to sign-in with the address kept.
  test('the Deal document print view, signed out, goes to the sign-in page with the address kept', async ({ page }) => {
    const path = '/app/deals/00000000-0000-4000-8000-000000000001/documents/00000000-0000-4000-8000-000000000002';
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(200);
    await expect(page, path).toHaveURL(new RegExp(`/sign-in\\?next=${encodeURIComponent(path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  });
});
