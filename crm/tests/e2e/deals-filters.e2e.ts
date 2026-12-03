import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { enforceProductionStylePolicy, LOCAL_NETWORK_ACCESS_OFF, trackViolations } from '../helpers/production-style-policy';
import { waitForHydration } from './hydration';

/**
 * Deals work filters (redesign leftovers item 1, switch deals_work_filters on)
 * through the design preview states (synthetic props): the pill chip row
 * (owner pick C13: 21st.dev Chip Filter 44978, adapted to links), keyboard
 * order and visible focus, screen-reader names, the current chip marked
 * without relying on colour, "Show more" and "Back to the start", "Nothing
 * waiting", the fallback notice, no Needs booking while the intake prompt is
 * off, and Accounts keeping today's chips. Axe, 390 px, 320 px reflow and
 * 200% zoom, reduced motion and the production style policy.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const STATES = [
  'deals-work-all',
  'deals-work-drafts',
  'deals-work-later-page',
  'deals-work-empty',
  'deals-work-failed',
  'deals-work-no-intake',
  'deals-work-accounts',
];
const WORK_CHIPS = ['Needs booking', 'Drafts', 'Missing details', 'Returned'];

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
  const response = await page.goto(`/preview/${state}`, { waitUntil: 'networkidle' });
  expect(response?.status(), state).toBe(200);
}

const chipNav = (page: Page) => page.getByRole('navigation', { name: 'Filter deals' });

test.describe('Deals work filters: accessibility', () => {
  for (const state of STATES) {
    test(`axe clean, one heading 1, no sideways page scroll at 1440, 390, 320 and 1280 at 200%: ${state}`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, state);
      expect(await axe(page)).toEqual([]);
      expect(await page.getByRole('heading', { level: 1 }).count()).toBe(1);
      for (const size of [
        { width: 390, height: 844 },
        { width: 320, height: 800 },
        { width: 640, height: 400 },
      ]) {
        await page.setViewportSize(size);
        await open(page, state);
        await noHorizontalScroll(page);
        expect(await axe(page), `${state} at ${size.width}x${size.height}`).toEqual([]);
      }
    });
  }
});

test.describe('Deals work filters: chips', () => {
  test('seven pill chips as links, one current (aria-current and a check), no counts, names for screen readers', async ({ page }) => {
    await open(page, 'deals-work-drafts');
    const nav = chipNav(page);
    const links = nav.getByRole('link');
    await expect(links).toHaveCount(7);
    await expect(nav.getByRole('radio')).toHaveCount(0);
    await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
    // The screen-reader words sit in a separate (block) sr-only span, so the computed name may hold a space before them (as in deals-list.e2e.ts).
    const current = nav.getByRole('link', { name: /^Drafts\s*: booking drafts you can continue$/ });
    await expect(current).toHaveAttribute('aria-current', 'page');
    await expect(current.locator('svg')).toHaveCount(1);
    await expect(nav.getByRole('link', { name: /^Returned\s*: bookings returned by Accounts$/ })).toHaveAttribute('href', '/app/deals?filter=returned');
    await expect(nav.getByRole('link', { name: /^Needs booking\s*: confirmed deals with no booking yet$/ })).toHaveAttribute('href', '/app/deals?filter=needs_booking');
    await expect(nav.getByRole('link', { name: /^Missing details\s*: booking drafts missing details$/ })).toHaveAttribute('href', '/app/deals?filter=missing_details');
    await expect(nav.getByRole('link', { name: /^Assigned to you\s*, owned by someone else$/ })).toHaveAttribute('href', '/app/deals?filter=assigned');
    await expect(nav).not.toContainText(/\(\d+\)/);
    await expect(page.getByRole('main')).not.toContainText('Counts include all pages.');
  });

  test('keyboard: Tab walks the chips in order; each shows the design-system focus outline outside the accent ring', async ({ page }) => {
    await open(page, 'deals-work-all');
    const links = chipNav(page).getByRole('link');
    // Keyboard modality first (as the Deals list focus test), so :focus-visible applies.
    await links.first().focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    const names = ['All deals you can see', 'Owned by you', 'Assigned to you', ...WORK_CHIPS];
    for (let i = 0; i < names.length; i += 1) {
      const link = links.nth(i);
      await expect(link).toBeFocused();
      await expect(link).toContainText(names[i]!);
      const style = await link.evaluate((el) => {
        const s = getComputedStyle(el);
        return { outline: s.outlineStyle, width: parseFloat(s.outlineWidth), color: s.outlineColor, offset: parseFloat(s.outlineOffset) };
      });
      expect(style).toEqual({ outline: 'solid', width: 2, color: 'rgb(0, 74, 173)', offset: 4 });
      await page.keyboard.press('Tab');
    }
  });

  test('phones: chips wrap, each at least 44 px tall', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, 'deals-work-all');
    const boxes = await chipNav(page).getByRole('link').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    expect(boxes).toHaveLength(7);
    for (const h of boxes) expect(h).toBeGreaterThanOrEqual(44);
    await noHorizontalScroll(page);
  });

  test('reduced motion: no colour transition on the chips', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page, 'deals-work-all');
    const properties = await chipNav(page).getByRole('link').evaluateAll((els) => els.map((el) => getComputedStyle(el).transitionProperty));
    expect(properties).toEqual(Array(7).fill('none'));
  });

  test('intake prompt off: no Needs booking chip; Accounts keeps today’s chips with counts', async ({ page }) => {
    await open(page, 'deals-work-no-intake');
    await expect(chipNav(page).getByRole('link')).toHaveCount(6);
    await expect(chipNav(page)).not.toContainText('Needs booking');
    await open(page, 'deals-work-accounts');
    const nav = chipNav(page);
    await expect(nav.getByRole('link')).toHaveCount(3);
    for (const chip of WORK_CHIPS) await expect(nav).not.toContainText(chip);
    await expect(nav.getByRole('link', { name: /All deals you can see \(107\)/ })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('main')).toContainText('Counts include all pages.');
  });
});

test.describe('Deals work filters: lists', () => {
  test('a work page: longest waiting first, Show more instead of the pager and the order switch', async ({ page }) => {
    await open(page, 'deals-work-drafts');
    const main = page.getByRole('main');
    await expect(main).toContainText('Order: longest waiting first');
    await expect(main.getByRole('group', { name: 'Order of deals' })).toHaveCount(0);
    await expect(main.locator('[data-slot="list-pager"]')).toHaveCount(0);
    const more = page.getByRole('navigation', { name: 'More waiting deals' }).getByRole('link', { name: 'Show more waiting deals' });
    await expect(more).toHaveAttribute('href', /^\/app\/deals\?filter=drafts&after=[A-Za-z0-9_-]+$/);
    await expect(main).toContainText('6 deals shown, longest waiting first');
    await expect(main.getByRole('link', { name: 'Back to the start' })).toHaveCount(0);
  });

  test('a later page: Back to the start, no Show more', async ({ page }) => {
    await open(page, 'deals-work-later-page');
    const nav = page.getByRole('navigation', { name: 'More waiting deals' });
    await expect(nav.getByRole('link', { name: 'Back to the start' })).toHaveAttribute('href', '/app/deals?filter=missing_details');
    await expect(nav.getByRole('link', { name: /Show more/ })).toHaveCount(0);
  });

  test('Nothing waiting (C8) is a status with a way back to all deals', async ({ page }) => {
    await open(page, 'deals-work-empty');
    const status = page.getByRole('main').getByRole('status').filter({ hasText: 'Nothing waiting' });
    await expect(status).toContainText('No deal is in Returned for you right now.');
    await expect(status.getByRole('link', { name: 'Show all deals' })).toHaveAttribute('href', '/app/deals');
  });

  test('a work list that did not load: All with one line, the pager back', async ({ page }) => {
    await open(page, 'deals-work-failed');
    const main = page.getByRole('main');
    await expect(main.locator('[data-slot="work-filter-notice"]')).toContainText('Drafts did not load. Showing all deals you can see instead.');
    await expect(chipNav(page).locator('[aria-current="page"]')).toContainText('All deals you can see');
    await expect(main.locator('[data-slot="list-pager"]')).toHaveCount(1);
  });
});

test.describe('Deals work filters: production style policy', () => {
  for (const state of STATES) {
    test(`zero CSP violations and no server-rendered style attribute in main: ${state}`, async ({ browser }) => {
      const context = await browser.newContext();
      const applied: string[] = [];
      await enforceProductionStylePolicy(context, applied, (url) => url.pathname === `/preview/${state}`);
      const { violations } = await trackViolations(context);
      const page = await context.newPage();
      await open(page, state);
      await waitForHydration(page);
      const html = await (await page.request.get(`/preview/${state}`)).text();
      expect(html, `${state}: no server-rendered style attribute in main`).not.toMatch(/<main[\s\S]*<[a-z][^>]*\sstyle="[\s\S]*<\/main>/i);
      expect(applied.length, `${state}: production style policy applied`).toBe(1);
      expect(violations).toEqual([]);
      await context.close();
    });
  }
});
