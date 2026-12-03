import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, type Request, test } from '@playwright/test';
import { enforceProductionStylePolicy, LOCAL_NETWORK_ACCESS_OFF, trackViolations } from '../helpers/production-style-policy';
import { waitForHydration } from './hydration';

/**
 * Staff walkthrough (redesign leftovers item 3, switch staff_walkthrough On)
 * through the design preview states (synthetic props; tours resolved by the
 * server module's own rules; marks go to a stand-in that writes nothing):
 * Next, Back, Done, "Skip tour", Escape and a click outside (and what each
 * sends to the server), arrows and Tab kept inside the card, focus moved in
 * and given back, the screen-reader order, steps without a screen part left
 * out, reduced motion (nothing moves), 200% zoom, the 390 px bottom card and
 * the Menu button on phones, the card never covering its target, axe, the
 * production style policy (zero violations), "Show me around" (replay, hidden
 * while the switch is Off) and the frozen-form guard. Owner pick C14:
 * 21st.dev Product Tour (laziekiki, 26918), adapted in
 * src/components/ui/product-tour.tsx.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function open(page: Page, state: string) {
  const response = await page.goto(`/preview/${state}`, { waitUntil: 'networkidle' });
  expect(response?.status(), state).toBe(200);
  await waitForHydration(page);
}

const card = (page: Page) => page.getByRole('dialog');
const next = (page: Page) => card(page).getByRole('button', { name: 'Next' });
const back = (page: Page) => card(page).getByRole('button', { name: 'Back' });
const done = (page: Page) => card(page).getByRole('button', { name: 'Done' });
const skip = (page: Page) => card(page).getByRole('button', { name: 'Skip tour' });

/** `total` null: any count (the step count depends on which screen parts the preview frame has). */
async function expectStep(page: Page, title: string, n: number, total: number | null) {
  await expect(card(page)).toBeVisible({ timeout: 10_000 });
  await expect(card(page)).toHaveAccessibleName(title);
  await expect(card(page).locator('[data-slot="product-tour-count"]')).toHaveText(total === null ? new RegExp(`^Step ${n} of \\d+$`) : `Step ${n} of ${total}`);
}

/** The marks the page sends (server action posts carrying a tour key). */
function recordMarks(page: Page): string[] {
  const marks: string[] = [];
  page.on('request', (request: Request) => {
    if (request.method() !== 'POST') return;
    const body = request.postData() ?? '';
    const match = /"tourKey":"([a-z_]+)","tourVersion":(\d+),"state":"([a-z]+)"/.exec(body);
    if (match) marks.push(`${match[1]} v${match[2]} ${match[3]}`);
  });
  return marks;
}

async function box(locator: Locator) {
  const b = await locator.boundingBox();
  expect(b).not.toBeNull();
  return b!;
}

function overlaps(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

async function axe(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  return results.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`);
}

async function noHorizontalScroll(page: Page) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

test.describe('Walkthrough: the shared tour on Home', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test('starts by itself: centred welcome, focus on Next, no Back; a step without its screen part is left out', async ({ page }) => {
    await open(page, 'wt-home');
    // Six approved cards; the preview frame has no bell (no notices), so five.
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await expect(card(page)).toHaveAttribute('data-layout', 'centre');
    await expect(next(page)).toBeFocused();
    await expect(back(page)).toHaveCount(0);
    await expect(page.locator('[data-slot="product-tour-spotlight"]')).toHaveCount(0);
  });

  test('Next, Back, the arrow keys, then Done: closes and marks the tour done; focus goes back to the page', async ({ page }) => {
    const marks = recordMarks(page);
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await next(page).click();
    await expectStep(page, 'Your menu', 2, 5);
    await expect(next(page)).toBeFocused();
    await back(page).click();
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await page.keyboard.press('ArrowRight');
    await expectStep(page, 'Your menu', 2, 5);
    await page.keyboard.press('ArrowLeft');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    // Enter presses the focused button only (Next here).
    await page.keyboard.press('Enter');
    await expectStep(page, 'Your menu', 2, 5);
    await next(page).click();
    await expectStep(page, 'Find a Deal or Lead', 3, 5);
    await next(page).click();
    await expectStep(page, 'What needs you', 4, 5);
    await next(page).click();
    await expectStep(page, 'Your account', 5, 5);
    await expect(next(page)).toHaveCount(0);
    await done(page).click();
    await expect(card(page)).toHaveCount(0);
    await expect.poll(() => marks).toEqual(['everyone v1 done']);
    await expect(page.locator('main#main')).toBeFocused();
    // Marked: it does not start again on this page.
    await page.waitForTimeout(1200);
    await expect(card(page)).toHaveCount(0);
  });

  test('"Skip tour" (the cross, with its tooltip) closes and marks skipped', async ({ page }) => {
    const marks = recordMarks(page);
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await skip(page).focus();
    await expect(page.getByRole('tooltip')).toHaveText('Skip tour');
    await skip(page).click();
    await expect(card(page)).toHaveCount(0);
    await expect.poll(() => marks).toEqual(['everyone v1 skipped']);
  });

  test('Escape closes and counts as later', async ({ page }) => {
    const marks = recordMarks(page);
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await next(page).click();
    await page.keyboard.press('Escape');
    await expect(card(page)).toHaveCount(0);
    await expect.poll(() => marks).toEqual(['everyone v1 later']);
  });

  test('a click outside the card closes it and counts as later, never as Next', async ({ page }) => {
    const marks = recordMarks(page);
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await page.mouse.click(1400, 20);
    await expect(card(page)).toHaveCount(0);
    await expect.poll(() => marks).toEqual(['everyone v1 later']);
  });

  test('another dialog is open: the tour waits, then starts once it closes (review P3)', async ({ page }) => {
    // A stand-in for an open dialog (quick search, the phone Menu sheet, a confirm box), there before the page script runs.
    await page.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        const box = document.createElement('div');
        box.setAttribute('role', 'dialog');
        box.setAttribute('data-state', 'open');
        box.setAttribute('aria-label', 'Synthetic open dialog');
        box.id = 'synthetic-open-dialog';
        document.body.appendChild(box);
      });
    });
    await open(page, 'wt-home');
    await page.waitForTimeout(1500);
    await expect(page.locator('[data-slot="product-tour-card"]')).toHaveCount(0);
    await page.evaluate(() => document.getElementById('synthetic-open-dialog')?.remove());
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
  });

  test('the address changes under an open tour: it closes and stores nothing (review P3)', async ({ page }) => {
    const marks = recordMarks(page);
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await next(page).click();
    await expectStep(page, 'Your menu', 2, 5);
    // As browser Back or a shortcut would: the address changes without a click on the card.
    await page.evaluate(() => window.history.pushState(null, '', '/preview/wt-home-elsewhere'));
    await expect(page.locator('[data-slot="product-tour-card"]')).toHaveCount(0);
    await page.waitForTimeout(800);
    expect(marks).toEqual([]);
  });

  test('Tab and Shift+Tab stay inside the card', async ({ page }) => {
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await next(page).click();
    await expectStep(page, 'Your menu', 2, 5);
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Tab');
      expect(await card(page).evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Shift+Tab');
      expect(await card(page).evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }
  });

  test('screen readers: a modal dialog named by its title, described by its text and "Step 2 of 5", read in order', async ({ page }) => {
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await next(page).click();
    await expectStep(page, 'Your menu', 2, 5);
    await expect(card(page)).toHaveAttribute('aria-modal', 'true');
    await expect(card(page)).toHaveAccessibleDescription(/^Everything you work on is here, in groups\..*Step 2 of 5$/);
    await expect(card(page)).toMatchAriaSnapshot(`
      - dialog "Your menu":
        - heading "Your menu" [level=2]
        - button "Skip tour"
        - paragraph: /Everything you work on is here/
        - text: Step 2 of 5
        - button "Back"
        - button "Next"
    `);
    // The dots are pictures only; the words carry the step (never colour alone).
    await expect(card(page).locator('[data-slot="product-tour-dots"]')).toHaveAttribute('aria-hidden', 'true');
  });

  test('the card never covers the part it points at', async ({ page }) => {
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    const targets = ['nav', 'find-box', 'home-needs-you', 'account-menu'];
    for (const name of targets) {
      await next(page).click();
      await expect(card(page)).toHaveAttribute('data-layout', 'bubble');
      await page.waitForTimeout(600);
      const target = await box(page.locator(`[data-tour="${name}"]`).first());
      expect(overlaps(await box(card(page)), target), name).toBe(false);
    }
  });

  test('nothing waiting: the card points at the empty message', async ({ page }) => {
    await open(page, 'wt-home-empty');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    for (let i = 0; i < 3; i += 1) await next(page).click();
    await expectStep(page, 'What needs you', 4, 5);
    await page.waitForTimeout(600);
    const spot = await box(page.locator('[data-slot="product-tour-spotlight"]'));
    const empty = await box(page.locator('[data-tour="home-needs-you-empty"]'));
    expect(overlaps(spot, empty)).toBe(true);
  });

  test('axe clean with the tour open (welcome and a pointed step)', async ({ page }) => {
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    expect(await axe(page)).toEqual([]);
    await next(page).click();
    await expectStep(page, 'Your menu', 2, 5);
    await page.waitForTimeout(600);
    expect(await axe(page)).toEqual([]);
  });
});

test.describe('Walkthrough: motion, zoom and phones', () => {
  test('reduced motion: nothing moves (the highlight is in place at once)', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await next(page).click();
    await expectStep(page, 'Your menu', 2, 5);
    const spot = page.locator('[data-slot="product-tour-spotlight"]');
    const first = await box(spot);
    await page.waitForTimeout(400);
    expect(await box(spot)).toEqual(first);
    const target = await box(page.locator('[data-tour="nav"]'));
    // The highlight is the target plus 6 px, kept inside the screen.
    expect(Math.abs(first.x - Math.max(0, target.x - 6))).toBeLessThan(2);
    await next(page).click();
    await expectStep(page, 'Find a Deal or Lead', 3, 5);
    // The step text can paint a frame before the highlight is placed on the new
    // target; wait for it to sit on the find box, then check it stays put.
    const findBox = await box(page.locator('[data-tour="find-box"]'));
    await expect.poll(async () => Math.abs((await box(spot)).y - Math.max(0, findBox.y - 6))).toBeLessThan(2);
    const moved = await box(spot);
    await page.waitForTimeout(400);
    expect(await box(spot)).toEqual(moved);
    const running = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length);
    expect(running).toBe(0);
  });

  test('200% zoom (1280 px shown at 640 px): the card fits, no sideways scroll, axe clean', async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 400 });
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    for (let i = 0; i < 4; i += 1) {
      const b = await box(card(page));
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(640);
      expect(b.height).toBeLessThanOrEqual(400);
      await noHorizontalScroll(page);
      await next(page).click();
    }
    expect(await axe(page)).toEqual([]);
  });

  test('390 px phone: a bottom card; menu parts point at the Menu button, the find box at the search button', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await next(page).click();
    await expectStep(page, 'Your menu', 2, 5);
    await expect(card(page)).toHaveAttribute('data-layout', /^phone-(bottom|top)$/);
    await page.waitForTimeout(600);
    const spot = await box(page.locator('[data-slot="product-tour-spotlight"]'));
    expect(overlaps(spot, await box(page.locator('[data-tour="menu-button"]')))).toBe(true);
    const c = await box(card(page));
    expect(c.width).toBeGreaterThan(390 - 30);
    expect(overlaps(c, await box(page.locator('[data-tour="menu-button"]')))).toBe(false);
    await expect(card(page)).toHaveAttribute('data-layout', 'phone-bottom');
    expect(Math.round(c.y + c.height)).toBe(844 - 12);
    await next(page).click();
    await expectStep(page, 'Find a Deal or Lead', 3, 5);
    await page.waitForTimeout(600);
    expect(overlaps(await box(page.locator('[data-slot="product-tour-spotlight"]')), await box(page.locator('[data-tour="find-button"]')))).toBe(true);
    await noHorizontalScroll(page);
    expect(await axe(page)).toEqual([]);
  });
});

test.describe('Walkthrough: role tours on their own pages', () => {
  // Declutter DC0 (tours version 2): the Quotations and Dues steps of the Sales tour and the Payment requests step of
  // the Purchase tour are removed; the Purchase tour ends on Suppliers.
  test('Sales on Deals: chips, search, first row, inside a Deal (no Quotations or Dues step)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, 'wt-deals');
    await expectStep(page, 'Pick what to work on', 1, 4);
    await expect(card(page)).toContainText('Tap Drafts, Missing details or Returned');
    await next(page).click();
    await expectStep(page, 'Search the list', 2, 4);
    await next(page).click();
    await expectStep(page, 'Open a Deal', 3, 4);
    await next(page).click();
    await expectStep(page, 'Inside a Deal', 4, 4);
    await expect(card(page)).not.toContainText(/Quotations|Dues/);
    expect(await axe(page)).toEqual([]);
  });

  test('Purchase on Purchase tasks: tabs, Next step, first row, Suppliers (no Payment requests step)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, 'wt-purchase');
    await expectStep(page, 'Your task list', 1, 4);
    await next(page).click();
    await expectStep(page, 'Take a task', 2, 4);
    await next(page).click();
    await expectStep(page, 'The task page', 3, 4);
    await next(page).click();
    await expectStep(page, 'Suppliers', 4, 4);
    await expect(card(page)).not.toContainText(/Payment requests|Rate contracts/);
    // No selling price or margin words in a desk tour.
    await expect(card(page)).not.toContainText(/price|margin/i);
  });

  test('Purchase on a phone: the Next step heading is hidden, so the card points at the first row', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, 'wt-purchase');
    await expectStep(page, 'Your task list', 1, 4);
    await next(page).click();
    await expectStep(page, 'Take a task', 2, 4);
    await page.waitForTimeout(600);
    expect(overlaps(await box(page.locator('[data-slot="product-tour-spotlight"]')), await box(page.locator('[data-tour="queue-first-row"]')))).toBe(true);
  });

  test('Super Admin on Settings › Overview', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, 'wt-settings');
    await expectStep(page, 'Settings areas', 1, null);
    await next(page).click();
    await expectStep(page, 'Overview at a glance', 2, null);
    expect(await axe(page)).toEqual([]);
  });
});

test.describe('Walkthrough: "Show me around", switch Off and frozen forms', () => {
  test('nothing due: no tour by itself; "Show me around" replays, Escape stores nothing, focus back on the account menu', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const marks = recordMarks(page);
    await open(page, 'wt-replay');
    await page.waitForTimeout(1200);
    await expect(card(page)).toHaveCount(0);
    await page.locator('[data-tour="account-menu"]').click();
    await page.getByRole('link', { name: 'Show me around' }).first().click();
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await page.keyboard.press('Escape');
    await expect(card(page)).toHaveCount(0);
    await expect(page.locator('[data-tour="account-menu"]')).toBeFocused();
    // A replay put off with Escape or a click outside never stores 'later' (a finished tour never comes back by itself).
    await page.waitForTimeout(500);
    expect(marks).toEqual([]);
    // A replay finished with Done is stored.
    await page.locator('[data-tour="account-menu"]').click();
    await page.getByRole('link', { name: 'Show me around' }).first().click();
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    await skip(page).click();
    await expect.poll(() => marks).toEqual(['everyone v1 skipped']);
  });

  test('nothing due or switch Off: the tour code is never fetched; a due tour fetches it once (review P2-1)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    // Only the card's own module (product-tour.tsx, with framer-motion) holds the name "product-tour-card".
    const tourCode: string[] = [];
    page.on('response', async (response) => {
      if (response.request().resourceType() !== 'script') return;
      const body = await response.text().catch(() => '');
      if (body.includes('product-tour-card')) tourCode.push(response.url());
    });
    for (const state of ['wt-off', 'wt-replay']) {
      await open(page, state);
      await page.waitForTimeout(1500);
      expect(tourCode, state).toEqual([]);
    }
    await open(page, 'wt-home');
    await expectStep(page, 'Welcome to TripNavigate', 1, 5);
    expect(tourCode.length).toBeGreaterThan(0);
  });

  test('switch Off: no tour and no "Show me around"', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, 'wt-off');
    await page.waitForTimeout(1500);
    await expect(card(page)).toHaveCount(0);
    await page.locator('[data-tour="account-menu"]').click();
    await expect(page.getByRole('link', { name: 'My access' }).first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Show me around' })).toHaveCount(0);
  });

  test('frozen forms: a tour named for the Book now address never starts there', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, 'wt-frozen-guard');
    await page.waitForTimeout(1500);
    await expect(card(page)).toHaveCount(0);
    await expect(page.locator('[data-slot="product-tour"]')).toHaveCount(0);
  });
});

test.describe('Walkthrough: production style policy', () => {
  for (const state of ['wt-home', 'wt-deals', 'wt-purchase', 'wt-settings']) {
    test(`zero CSP violations while the tour runs and no server-rendered style attribute: ${state}`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const applied: string[] = [];
      await enforceProductionStylePolicy(context, applied, (url) => url.pathname === `/preview/${state}`);
      const { violations } = await trackViolations(context);
      const page = await context.newPage();
      await open(page, state);
      await expect(card(page)).toBeVisible({ timeout: 10_000 });
      // Walk two steps: the highlight and the card are positioned (style through the CSSOM) and move.
      await next(page).click();
      await page.waitForTimeout(500);
      await next(page).click();
      await page.waitForTimeout(500);
      const html = await (await page.request.get(`/preview/${state}`)).text();
      expect(html, `${state}: the tour is not in the server HTML`).not.toContain('data-slot="product-tour');
      expect(html, `${state}: no server-rendered style attribute in main`).not.toMatch(/<main[\s\S]*<[a-z][^>]*\sstyle="[\s\S]*<\/main>/i);
      expect(applied.length, `${state}: production style policy applied`).toBe(1);
      expect(violations).toEqual([]);
      await context.close();
    });
  }

  test('reduced motion and a phone under the production style policy', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const applied: string[] = [];
    await enforceProductionStylePolicy(context, applied, (url) => url.pathname === '/preview/wt-home');
    const { violations } = await trackViolations(context);
    const page = await context.newPage();
    await open(page, 'wt-home');
    await expect(card(page)).toBeVisible({ timeout: 10_000 });
    for (let i = 0; i < 4; i += 1) await next(page).click();
    await done(page).click();
    expect(applied.length).toBe(1);
    expect(violations).toEqual([]);
    await context.close();
  });
});
