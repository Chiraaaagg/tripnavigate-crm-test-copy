import { mkdirSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { pageReady } from '../helpers/page-ready';

/**
 * Batch 1 release 1 (contract-release1.md 5.6 and 6.4) through the
 * design-preview gallery: layout at 1280 and 375 px and at 200 % zoom,
 * keyboard order, focus on the first wrong field, announced errors and axe.
 * Synthetic props, no Supabase: every answer that comes from the database
 * (refusals, moves, notices) is proved and pictured by the journey
 * tests/e2e/b1r1-release1.real.e2e.ts, never here.
 */

test.use({ reducedMotion: 'reduce' });

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const SHOTS = 'test-results/b1r1-gallery';
mkdirSync(SHOTS, { recursive: true });

const STATES = [
  'b1r1-purchase-move',
  'b1r1-purchase-move-nobody',
  'b1r1-purchase-change-waiting',
  'b1r1-purchase-after-change',
  'b1r1-purchase-request-queued',
  'b1r1-purchase-request-failed',
  'b1r1-flight-move',
  'b1r1-notices-bell',
];
const SHORT_REASON = 'Write a reason of 10 to 300 characters.';
const REQUEST_FIRST = 'Send the booking request for the latest final rate to the supplier first.';

async function open(page: Page, state: string) {
  const response = await page.goto(`/preview/${state}`);
  expect(response?.status(), `${state} opens`).toBe(200);
  await expect(page.getByRole('heading', { level: 1 })).toBeAttached();
  await pageReady(page);
}

async function axe(page: Page): Promise<string[]> {
  const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

async function noSidewaysScroll(page: Page, label: string) {
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(sw, `sideways scroll ${label}`).toBeLessThanOrEqual(cw);
}

async function zoom200(page: Page) {
  await page.setViewportSize({ width: 640, height: 900 });
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
}

/**
 * The Flight workspace is measured as flight-screens.e2e.ts measures it: 200 % zoom of a 1280 px window is 640 px.
 * 320 px is 400 % zoom. With doubled text on top of 640 px, the new button stays inside the window and adds no width.
 */
async function flightZoom(page: Page) {
  for (const width of [320, 640]) {
    await page.setViewportSize({ width, height: 900 });
    await noSidewaysScroll(page, `flights at ${width} px`);
    const box = await page.getByRole('button', { name: 'Move finished flights' }).boundingBox();
    expect(box!.x + box!.width, `the new button stays inside ${width} px`).toBeLessThanOrEqual(width);
  }
  const widths = await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
    const button = [...document.querySelectorAll<HTMLElement>('main button')].find((b) => b.textContent === 'Move finished flights')!;
    const right = button.getBoundingClientRect().right;
    const wide = document.documentElement.scrollWidth;
    button.style.display = 'none';
    const without = document.documentElement.scrollWidth;
    button.style.display = '';
    return { right, wide, without };
  });
  expect(widths.right, 'the new button stays inside the window with doubled text').toBeLessThanOrEqual(640);
  expect(widths.wide, 'the new button adds no width with doubled text').toBeLessThanOrEqual(widths.without);
}

/** Wait for a drawer's slide-in to finish. */
const settled = (page: Page) => page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));

const focusVisible = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return false;
    const s = getComputedStyle(el);
    return (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || (s.boxShadow !== 'none' && s.boxShadow !== '');
  });

async function shot(page: Page, name: string, at?: Locator) {
  if (at) await at.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: !at });
}

const moveForm = (page: Page) => page.getByRole('form', { name: 'Move this booked work' });

for (const state of STATES) {
  test(`${state}: axe clean, one h1, no sideways scroll at 1280 and 375 px and at 200 % zoom`, async ({ page }) => {
    test.setTimeout(120_000);
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 900 });
      await open(page, state);
      await noSidewaysScroll(page, `${state} at ${width}`);
      expect(await axe(page), `${state} at ${width}`).toEqual([]);
      expect(await page.getByRole('heading', { level: 1 }).count(), state).toBe(1);
      await shot(page, `${state}-${width}`);
    }
    await open(page, state);
    if (state === 'b1r1-flight-move') {
      await flightZoom(page);
    } else {
      await zoom200(page);
      await noSidewaysScroll(page, `${state} at 200 %`);
    }
    await shot(page, `${state}-zoom200`);
  });
}

test('move booked work: labels, keyboard order, and a short reason is named beside the field and takes the focus', async ({ page }) => {
  await open(page, 'b1r1-purchase-move');
  const form = moveForm(page);
  const to = form.getByLabel('Move to');
  const reason = form.getByLabel('Why are you moving this work?');
  const submit = form.getByRole('button', { name: 'Move this booked work' });
  await expect(to).toHaveAccessibleDescription(/Everything recorded stays\./);
  await expect(reason).toHaveAccessibleDescription('10 to 300 characters. Staff who review the history can read it.');

  await to.focus();
  expect(await focusVisible(page)).toBe(true);
  await page.keyboard.press('Tab');
  await expect(reason).toBeFocused();
  expect(await focusVisible(page)).toBe(true);
  await page.keyboard.type('Too short');
  await page.keyboard.press('Tab');
  await expect(submit).toBeFocused();
  expect(await focusVisible(page)).toBe(true);
  await page.keyboard.press('Enter');

  await expect(reason).toBeFocused();
  await expect(form.getByRole('alert')).toHaveText(SHORT_REASON);
  await expect(reason).toHaveAttribute('aria-invalid', 'true');
  await expect(reason).toHaveAccessibleDescription(new RegExp(SHORT_REASON.replace(/\./g, '\\.')));
  await expect(reason).toHaveValue('Too short');
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await noSidewaysScroll(page, `short reason at ${width}`);
    expect(await axe(page)).toEqual([]);
    await shot(page, `purchase-move-short-reason-${width}`, form);
  }
  await zoom200(page);
  await noSidewaysScroll(page, 'short reason at 200 %');
  await shot(page, 'purchase-move-short-reason-zoom200', form);
});

test('move booked work: with no colleague the card says so and has no form', async ({ page }) => {
  await open(page, 'b1r1-purchase-move-nobody');
  await expect(page.getByRole('heading', { name: 'Move this booked work' })).toBeVisible();
  await expect(page.getByText('No other active Purchase colleague can take this task.')).toBeVisible();
  await expect(moveForm(page)).toHaveCount(0);
});

test('a change waits: the confirmation is unavailable and names the change', async ({ page }) => {
  await open(page, 'b1r1-purchase-change-waiting');
  const part = page.locator('#purchase-next-confirmation');
  const button = part.getByRole('button', { name: 'Record supplier confirmation' });
  await expect(button).toHaveAttribute('aria-disabled', 'true');
  await expect(button).toHaveAccessibleDescription(
    'Change CR-2026-000001 to this booking is approved and not finished yet. Confirm this service after the change is applied or withdrawn.',
  );
  await button.focus();
  expect(await focusVisible(page)).toBe(true);
  await expect(page.locator('#supplier-ref')).toHaveCount(0);
});

for (const state of ['b1r1-purchase-after-change', 'b1r1-purchase-request-queued']) {
  test(`${state}: the booking request comes first, and the header button reaches it`, async ({ page }) => {
    await open(page, state);
    const main = page.locator('main');
    await expect(page.locator('#supplier-ref')).toHaveCount(0);
    await expect(page.locator('#purchase-next-confirmation')).toHaveCount(0);
    await expect(main.getByText(/^\s*Booking request (marked as sent|sending…)/)).toBeVisible();
    await expect(main.getByRole('button', { name: 'Record supplier confirmation' })).toHaveAccessibleDescription(REQUEST_FIRST);
    await expect(page.locator('#purchase-next-booking-request').getByRole('button', { name: 'Send booking request again' })).toBeVisible();
    await expect(main.locator('a[href$="#purchase-next-booking-request"]')).toHaveCount(1);
  });
}

test('a request that could not be sent: the first request is offered, as before', async ({ page }) => {
  await open(page, 'b1r1-purchase-request-failed');
  await expect(page.locator('#purchase-next-booking-request').getByRole('button', { name: 'Send booking request', exact: true })).toBeVisible();
  await expect(page.locator('#supplier-ref')).toHaveCount(0);
});

test('a request sent and nothing missing: the confirmation form is there, as before', async ({ page }) => {
  await open(page, 'pb-task-work-go-ahead-given');
  const confirm = page.locator('#purchase-next-confirmation').getByRole('button', { name: 'Record supplier confirmation', exact: true });
  await expect(confirm).toBeEnabled();
  await expect(confirm).not.toHaveAttribute('aria-disabled', 'true');
  await expect(page.locator('#purchase-next-booking-request')).toHaveCount(0);
  await expect(page.getByText(REQUEST_FIRST)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send booking request again' })).toBeVisible();
  await confirm.click();
  await expect(page.getByRole('dialog').getByLabel('Supplier confirmation reference')).toBeVisible();
});

test('move finished flights: the drawer opens and closes by keyboard; wrong fields are named and the first takes the focus', async ({ page }) => {
  await open(page, 'b1r1-flight-move');
  await expect(page.getByRole('button', { name: 'Move to another colleague' })).toHaveCount(0);
  const trigger = page.getByRole('button', { name: 'Move finished flights' });
  await trigger.focus();
  expect(await focusVisible(page)).toBe(true);
  await page.keyboard.press('Enter');
  const drawer = page.getByRole('dialog', { name: 'Move these finished flights' });
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAccessibleDescription(
    'All finished flights of this Deal move together. The new colleague can then enter airline charges and take new flights of this Deal.',
  );
  await settled(page);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await noSidewaysScroll(page, `drawer at ${width}`);
    expect(await axe(page)).toEqual([]);
    await shot(page, `flight-move-open-${width}`, drawer);
  }
  const to = drawer.getByLabel('Move to');
  const reason = drawer.getByLabel('Reason');
  await drawer.getByRole('button', { name: 'Move the flights' }).click();
  await expect(to).toBeFocused();
  await expect(drawer.getByText('Choose a Flight colleague.')).toBeVisible();
  await expect(drawer.getByText(SHORT_REASON)).toBeVisible();
  await to.selectOption({ label: 'Synthetic Flight Colleague' });
  await reason.fill('Too short');
  await drawer.getByRole('button', { name: 'Move the flights' }).click();
  await expect(reason).toBeFocused();
  await expect(drawer.getByText('Choose a Flight colleague.')).toHaveCount(0);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await axe(page)).toEqual([]);
    await shot(page, `flight-move-short-reason-${width}`, drawer);
  }
  await page.setViewportSize({ width: 640, height: 900 });
  await noSidewaysScroll(page, 'drawer at 200 %');
  await shot(page, 'flight-move-zoom200', drawer);
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('the bell shows the new holder’s notice and the kind the app now knows', async ({ page }) => {
  await open(page, 'b1r1-notices-bell');
  await expect(page.getByText('SYN-JOD-206 purchase work is now yours').first()).toBeVisible();
  await expect(page.getByText('Example Lake Hotel · Udaipur was moved to another person by the Manager.').first()).toBeVisible();
});
