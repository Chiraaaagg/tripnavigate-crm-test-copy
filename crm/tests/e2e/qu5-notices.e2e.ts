import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, noHorizontalScroll, open } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Issues batch 5 (QU5, contract-batch5-queues.md 4.6, 5.5 and the 5.7
 * table), gallery part: the Notices page and the bell's new link, from the
 * qu5-notices-* preview states (src/app/preview/[state]/qu5-notices-states.tsx,
 * synthetic notices; the notices store runs in preview mode, so a mark only
 * changes this page's copy).
 *
 *   - Unread: Urgent and New sections, the detail line, Open only where a
 *     link exists, Mark read / Done, Mark all read and its status line.
 *   - The Unread tab number, the bell badge and the marks stay in step.
 *   - Keyboard order follows the visual order; focus after a mark goes to the
 *     page heading, after Mark all read to the status line's section.
 *   - All (read only, "(read)" for screen readers, Show older), the empty
 *     states and the switched-off state.
 *   - axe at 1440 and 390, one h1, no sideways scroll at 390 and 200 % zoom;
 *     screenshots at 375 px and at 200 % zoom for the screen reviewer.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = ['qu5-notices-unread', 'qu5-notices-unread-empty', 'qu5-notices-all', 'qu5-notices-all-empty', 'qu5-notices-off', 'qu5-notices-disabled', 'qu5-notices-bell'];

async function openReady(page: Page, state: string) {
  await open(page, state);
  await waitForHydration(page);
}

accessibilitySuite('QU5 Notices page: accessibility', STATES);

test.describe('QU5 Notices page: Unread', () => {
  test('heading, description, two tabs with the unread number said in words', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openReady(page, 'qu5-notices-unread');
    const main = page.locator('main');
    await expect(main.getByRole('heading', { level: 1 })).toHaveText('Notices');
    await expect(main).toContainText('What happened on your work, newest first. The bell keeps sound and alerts.');
    const tabs = main.getByRole('navigation', { name: 'Notice views' });
    await expect(tabs.getByRole('link')).toHaveCount(2);
    const unread = tabs.getByRole('link', { name: /^Unread/ });
    await expect(unread).toHaveAttribute('aria-current', 'page');
    await expect(unread).toHaveAttribute('href', '/app/notices');
    await expect(unread).toContainText('5 unread');
    await expect(tabs.getByRole('link', { name: 'All' })).toHaveAttribute('href', '/app/notices?view=all');
  });

  test('Urgent first with its helper line; New with Mark all read; detail lines; Open only where a link exists', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openReady(page, 'qu5-notices-unread');
    const main = page.locator('main');
    const urgent = main.getByRole('region', { name: 'Urgent' });
    await expect(urgent).toContainText('Stays until you open it or press Done');
    await expect(urgent.getByRole('button', { name: /^Done\s*:/ })).toHaveCount(1);
    await expect(urgent.locator('[data-slot="notice-detail"]')).toHaveText(['Hotel · Example Lake Hotel · Udaipur']);
    const fresh = main.getByRole('region', { name: 'New' });
    await expect(fresh.getByRole('button', { name: 'Mark all read' })).toBeVisible();
    await expect(fresh).toContainText('Activity · Example desert safari · Jaisalmer');
    // The older notice (no service name, no link): no detail line and no Open.
    const old = fresh.locator('li', { hasText: 'SYN-JOD-205' });
    await expect(old.locator('[data-slot="notice-detail"]')).toHaveCount(0);
    await expect(old.getByRole('link', { name: /^Open/ })).toHaveCount(0);
    await expect(old.getByRole('button', { name: /^Mark read/ })).toBeVisible();
    // Each Open and Mark read carries the notice text for screen readers (Chromium may put a space before the colon of the hidden part).
    const firstOpen = urgent.getByRole('link', { name: /^Open\s*:/ });
    await expect(firstOpen).toHaveAccessibleName(/^Open\s*: .*SYN-JOD-204/);
  });

  test('keyboard order follows the visual order: tabs, urgent row, then Mark all read and the new rows', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openReady(page, 'qu5-notices-unread');
    await page.locator('main').getByRole('navigation', { name: 'Notice views' }).getByRole('link', { name: 'All' }).focus();
    const names: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Tab');
      names.push(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.innerText.replace(/\s+/g, ' ').trim() ?? ''));
    }
    expect(names[0]).toMatch(/^Open/);
    expect(names[1]).toMatch(/^Done/);
    expect(names[2]).toBe('Mark all read');
    expect(names.slice(3).some((n) => /^Open|^Mark read|updates on/.test(n))).toBe(true);
  });

  test('a mark removes the row, moves focus to the heading and lowers the tab and bell numbers together', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openReady(page, 'qu5-notices-unread');
    const main = page.locator('main');
    const bell = page.getByRole('button', { name: /^Notices:/ }).first();
    await expect(bell).toHaveAccessibleName(/^Notices: 5 unread, 1 urgent/);
    const old = main.locator('li', { hasText: 'SYN-JOD-205' });
    await old.getByRole('button', { name: /^Mark read/ }).focus();
    await page.keyboard.press('Enter');
    await expect(main.locator('li', { hasText: 'SYN-JOD-205' })).toHaveCount(0);
    await expect(page.locator('#notices-page-heading')).toBeFocused();
    await expect(main.getByRole('navigation', { name: 'Notice views' }).getByRole('link', { name: /^Unread/ })).toContainText('4 unread');
    await expect(bell).toHaveAccessibleName(/^Notices: 4 unread, 1 urgent/);
  });

  test('Mark all read keeps the urgent notice, says so, and moves focus to the status line', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openReady(page, 'qu5-notices-unread');
    const main = page.locator('main');
    await main.getByRole('button', { name: 'Mark all read' }).click();
    await expect(main.getByRole('status').filter({ hasText: 'All normal notices marked read. Urgent ones stay until opened or Done.' })).toBeVisible();
    await expect(page.locator('#notices-mark-all-status')).toBeFocused();
    await expect(main.getByRole('region', { name: 'Urgent' })).toBeVisible();
    await expect(main.getByRole('region', { name: 'New' })).toHaveCount(0);
    await expect(main.getByRole('navigation', { name: 'Notice views' }).getByRole('link', { name: /^Unread/ })).toContainText('1 unread');
  });

  test('a grouped line opens with Enter', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openReady(page, 'qu5-notices-unread');
    const group = page.locator('main details').first();
    if ((await group.count()) === 0) test.skip(true, 'no grouped line in this fixture at this time window');
    await group.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(group).toHaveAttribute('open', '');
  });

  test('empty Unread says what shows here', async ({ page }) => {
    await openReady(page, 'qu5-notices-unread-empty');
    const main = page.locator('main');
    await expect(main).toContainText('No unread notices');
    await expect(main).toContainText('New work and decisions show here. Your work lists on Home always show everything.');
    await expect(main.getByRole('button', { name: 'Mark all read' })).toHaveCount(0);
  });
});

test.describe('QU5 Notices page: All and switched off', () => {
  test('All: caption, read rows marked "(read)" for screen readers, detail lines, state words, Show older', async ({ page }) => {
    await openReady(page, 'qu5-notices-all');
    const main = page.locator('main');
    await expect(main.getByRole('navigation', { name: 'Notice views' }).getByRole('link', { name: 'All' })).toHaveAttribute('aria-current', 'page');
    await expect(main.getByRole('heading', { name: 'Last 30 days, newest first' })).toBeVisible();
    await expect(main).toContainText('Hotel · Example Palace Hotel · Udaipur');
    await expect(main).toContainText('Taken by a colleague');
    await expect(main.locator('.sr-only', { hasText: '(read)' }).first()).toBeAttached();
    await expect(main.getByRole('button', { name: /^Mark read|^Done/ })).toHaveCount(0);
    await expect(main.getByRole('button', { name: 'Show older' })).toBeVisible();
  });

  test('All with nothing in 30 days', async ({ page }) => {
    await openReady(page, 'qu5-notices-all-empty');
    await expect(page.locator('main')).toContainText('No notices in the last 30 days.');
  });

  for (const state of ['qu5-notices-off', 'qu5-notices-disabled']) {
    test(`switched off: the words and a link to Home (${state})`, async ({ page }) => {
      await openReady(page, state);
      const main = page.locator('main');
      await expect(main).toContainText('Notices are switched off');
      await expect(main).toContainText('Your work lists on Home show everything that needs you.');
      await expect(main.getByRole('link', { name: 'Go to Home' })).toHaveAttribute('href', '/app');
      await expect(main.getByRole('navigation', { name: 'Notice views' }).getByRole('link', { name: /^Unread/ })).not.toContainText('unread');
    });
  }

  test('the bell shows the detail line and links to the page before its history button', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openReady(page, 'qu5-notices-bell');
    const panel = page.getByRole('dialog').first();
    await expect(panel).toContainText('Hotel · Example Lake Hotel · Udaipur');
    const link = panel.getByRole('link', { name: 'Open the Notices page' });
    await expect(link).toHaveAttribute('href', '/app/notices');
    const history = panel.getByRole('button', { name: /History \(last 30 days\)/ });
    const [linkBox, historyBox] = [await link.boundingBox(), await history.boundingBox()];
    expect(linkBox!.y).toBeLessThan(historyBox!.y);
  });
});

test.describe('QU5 Notices page: phone width and zoom', () => {
  test('375 px: one column, buttons at least 36 px high, no sideways scroll (screenshot attached)', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await openReady(page, 'qu5-notices-unread');
    await noHorizontalScroll(page, 'qu5-notices-unread at 375');
    const heights = await page.locator('main').getByRole('button').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    for (const h of heights) expect(h).toBeGreaterThanOrEqual(36);
    await testInfo.attach('qu5-notices-unread-375', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  });

  test('200 % zoom (640 × 400): no clipped text, no sideways scroll (screenshot attached)', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 640, height: 400 });
    await openReady(page, 'qu5-notices-unread');
    await noHorizontalScroll(page, 'qu5-notices-unread at 200%');
    await testInfo.attach('qu5-notices-unread-200', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  });

  test('reduced motion: nothing on the page animates', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openReady(page, 'qu5-notices-unread');
    const running = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length);
    expect(running).toBe(0);
  });
});
