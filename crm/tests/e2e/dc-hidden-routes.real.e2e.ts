import { expect, test, type Page } from '@playwright/test';
import { isHiddenAddress } from '../../src/app/app/hidden-areas';
import { type UserKey, configured, prepareUsers, signIn } from './acc-real-support';
import { CLOSED_FILES, CLOSED_PAGES, KEPT_OPEN, SWITCH_GATED_FILES, SWITCH_GATED_PAGES } from './dc-hidden-support';

/**
 * Declutter DC0 (build contract section 2.1), real-stack part: for every role,
 * signed in through the real screens (password + TOTP, synthetic users of
 * acc-real-support.ts),
 *
 *   - every closed page shows the "Page not found" screen (under the Accounts
 *     loading screen the status may be 200, so the content is asserted);
 *   - every closed route handler answers 404;
 *   - the addresses kept open still open for the same roles;
 *   - no link on the pages of the role's menu leads to a closed address.
 *
 * Synthetic ids only; nothing is written apart from the synthetic users.
 * The gallery part (menu gallery, signed-out redirect) is
 * tests/e2e/dc-hidden-routes.e2e.ts.
 */

test.describe.configure({ mode: 'serial' });
test.skip(!configured, 'needs the real local stack (TEST_DATABASE_URL, Supabase URL and keys)');

const ROLES: UserKey[] = ['sales', 'accA', 'manager', 'purchase', 'flight', 'visa'];
let secrets: Record<UserKey, string>;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  secrets = await prepareUsers();
});

async function expectNotFound(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
  await expect(page, path).not.toHaveURL(/\/sign-in/);
}

/** Same-origin addresses of every link on the page, without query or hash. */
async function linksOn(page: Page): Promise<string[]> {
  const hrefs = await page.locator('a[href]').evaluateAll((links) => links.map((a) => a.getAttribute('href') ?? ''));
  return hrefs.filter((h) => h.startsWith('/'));
}

for (const role of ROLES) {
  test(`${role}: closed addresses answer "not found", kept ones open, no link leads to a closed address`, async ({ browser }) => {
    test.setTimeout(600_000);
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page, role, secrets);

      for (const path of CLOSED_PAGES) await expectNotFound(page, path);

      for (const path of CLOSED_FILES) {
        const response = await page.request.get(path, { maxRedirects: 0 });
        expect(response.status(), path).toBe(404);
      }

      // Payment approval (batch 3): Supplier payments has its own gate; whoever may not use Accounts never opens
      // it (Accounts is left out here: other journeys may switch supplier payment approval On).
      if (role !== 'accA') {
        for (const path of SWITCH_GATED_PAGES) await expectNotFound(page, path);
        for (const path of SWITCH_GATED_FILES) {
          const response = await page.request.get(path, { maxRedirects: 0 });
          expect(response.status(), path).toBe(404);
        }
      }

      for (const kept of KEPT_OPEN.filter((k) => (k.roles as readonly string[]).includes(role))) {
        await page.goto(kept.path);
        await page.waitForLoadState('networkidle');
        await expect(page, kept.path).toHaveURL(new RegExp(`${kept.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\?|$)`));
        await expect(page.getByRole('navigation', { name: 'Main' }), kept.path).toBeVisible();
        await expect(page.getByText('Page not found', { exact: true }), kept.path).toHaveCount(0);
      }

      // Crawl: Home, then every page the role's menu links to.
      await page.goto('/app');
      const menu = page.getByRole('navigation', { name: 'Main' });
      await expect(menu).toBeVisible();
      const menuLinks = await menu.locator('a[href]').evaluateAll((links) => links.map((a) => a.getAttribute('href') ?? ''));
      expect(menuLinks.filter((h) => isHiddenAddress(h)), `${role}: menu`).toEqual([]);
      const pages = [...new Set(['/app', ...menuLinks.filter((h) => h.startsWith('/app')).map((h) => h.split(/[?#]/, 1)[0] ?? h)])];
      for (const path of pages) {
        await page.goto(path);
        await page.waitForLoadState('networkidle');
        const closed = (await linksOn(page)).filter((h) => isHiddenAddress(h));
        expect(closed, `${role} on ${path}: links to closed addresses`).toEqual([]);
      }
    } finally {
      await context.close();
    }
  });
}
