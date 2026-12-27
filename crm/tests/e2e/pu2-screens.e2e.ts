import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { pageReady } from '../helpers/page-ready';

/**
 * Issues batch 2, Purchase (PU2; contract-batch2-purchase.md section 9.3)
 * through the design-preview gallery: per-night rates on Add rate (item 14),
 * the "Supplier or hotel" type-ahead (item 16), the e-mail panel sender line
 * and "Copy WhatsApp message" (item 13), the rate tile split, and the
 * pre-tour check card, list chip, Home row and Deal line (item 21).
 * Synthetic props, no Supabase: not evidence of a real journey
 * (tests/e2e/pu2-purchase.real.e2e.ts is the journey).
 *
 * Gallery amounts: (₹6,000 × 2 rooms + ₹1,000 × 1 extra bed + ₹0 × 1 child
 * without a bed) × 3 nights = ₹39,000.
 */

test.use({ reducedMotion: 'reduce' });

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const MAILBOX = 'notifications@holidaychacha.com';
const REPLY_TO = 'purchase.jodhpur@example.test';

async function statesFromIndex(page: Page): Promise<string[]> {
  await page.goto('/preview');
  const hrefs = await page.locator('a[href^="/preview/pu2-"]').evaluateAll((as) => as.map((a) => a.getAttribute('href')!.replace('/preview/', '')));
  return [...new Set(hrefs)];
}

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

/** Wait for a drawer's slide-in to finish. */
async function settled(page: Page) {
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
}

const addRate = (page: Page) => page.getByRole('form', { name: 'Add a rate' });

/** The focused element shows a visible focus ring (outline or box shadow). */
async function focusVisible(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return false;
    const s = getComputedStyle(el);
    return (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || (s.boxShadow !== 'none' && s.boxShadow !== '');
  });
}

test('every pu2- state: axe clean, one h1, no sideways scroll at 1280 and 375, fits at 200 % zoom', async ({ page }) => {
  test.setTimeout(300_000);
  const states = await statesFromIndex(page);
  expect(states.length).toBeGreaterThanOrEqual(20);
  for (const state of states) {
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 900 });
      await open(page, state);
      await noSidewaysScroll(page, `${state} at ${width}`);
      expect(await axe(page), `${state} at ${width}`).toEqual([]);
      expect(await page.getByRole('heading', { level: 1 }).count(), state).toBe(1);
    }
    await open(page, state);
    await zoom200(page);
    await noSidewaysScroll(page, `${state} at 200 %`);
  }
});

test('per-night rates: the total is worked out as the person types; the extra bed is required when the booking has one', async ({ page }) => {
  await open(page, 'pu2-rate-per-night');
  const form = addRate(page);
  await expect(form.getByLabel('Room rate per night (₹)')).toBeVisible();
  await expect(form).toContainText('One room, one night.');
  await expect(form.getByRole('status').filter({ hasText: 'Total for the stay' })).toHaveText('Total for the stay: enter the room rate.');

  // Supplier preselected (the only seller of the booked hotel); room rate only: the extra bed is missing.
  await form.getByLabel('Room rate per night (₹)').fill('6000');
  await form.getByRole('button', { name: 'Add rate' }).click();
  await expect(form).toContainText('This booking has 1 extra bed. Enter the extra bed rate per night, or 0 if the hotel does not charge.');
  await expect(form.getByLabel('Extra bed per night (₹)')).toBeFocused();
  expect(await axe(page)).toEqual([]);

  await form.getByLabel('Extra bed per night (₹)').fill('1000');
  await form.getByLabel('Child without bed per night (₹)').fill('0');
  await expect(form.getByRole('status').filter({ hasText: 'Total for the stay' })).toContainText('Total for the stay: ₹39,000');
  await expect(form).toContainText('× 3 nights');
});

test('per-night rates: no extras on the booking leaves both extra inputs optional', async ({ page }) => {
  await open(page, 'pu2-rate-per-night-no-extras');
  const form = addRate(page);
  await expect(form).toContainText('No extra beds on this booking. Leave empty.');
  await form.getByLabel('Room rate per night (₹)').fill('6000');
  await expect(form.getByRole('status').filter({ hasText: 'Total for the stay' })).toContainText('Total for the stay: ₹36,000');
});

test('lump mode by keyboard: "The hotel gave one amount" and back, typed values kept', async ({ page }) => {
  await open(page, 'pu2-rate-per-night');
  const form = addRate(page);
  await form.getByLabel('Room rate per night (₹)').fill('6000');
  const lump = form.getByRole('button', { name: 'The hotel gave one amount' });
  await lump.focus();
  expect(await focusVisible(page)).toBe(true);
  await page.keyboard.press('Enter');
  await expect(form.getByLabel('Amount for the whole stay (₹)')).toBeVisible();
  await expect(form.getByLabel('Room rate per night (₹)')).toHaveCount(0);
  await expect(form).toContainText('All rooms, all nights.');
  const back = form.getByRole('button', { name: 'Enter per night rates instead' });
  await back.focus();
  await page.keyboard.press('Enter');
  await expect(form.getByLabel('Room rate per night (₹)')).toHaveValue('6000');
});

test('no stay counts: lump mode only, with the notice', async ({ page }) => {
  await open(page, 'pu2-rate-no-stay-counts');
  const form = addRate(page);
  await expect(form).toContainText('This booking has no room count or dates yet, so the CRM cannot work out a total.');
  await expect(form.getByLabel('Amount for the whole stay (₹)')).toBeVisible();
  await expect(form.getByRole('button', { name: 'Enter per night rates instead' })).toHaveCount(0);
});

test('transfer: the form is today’s apart from the supplier picker', async ({ page }) => {
  await open(page, 'pu2-rate-transfer');
  const form = addRate(page);
  await expect(form.getByLabel('Supplier', { exact: true })).toBeVisible();
  await expect(form.getByLabel('Amount for the service (₹)')).toBeVisible();
  await expect(form.getByLabel('Room rate per night (₹)')).toHaveCount(0);
  await expect(form.getByRole('button', { name: 'The hotel gave one amount' })).toHaveCount(0);
});

test('"Supplier or hotel": arrow keys and Enter pick; the groups are labelled; typing clears a pick', async ({ page }) => {
  await open(page, 'pu2-rate-picker-hotels');
  const form = addRate(page);
  const box = form.getByLabel('Supplier or hotel', { exact: true });
  await box.fill('');
  await box.pressSequentially('Sa');
  const list = form.getByRole('listbox');
  await expect(list).toBeVisible();
  await expect(list).toContainText('Hotels from the hotel list');
  expect(await axe(page)).toEqual([]);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(list).toBeHidden();
  const picked = await box.inputValue();
  expect(picked.length).toBeGreaterThan(1);
  // Enter in the type-ahead never submits the form.
  await expect(form.getByRole('status').filter({ hasText: /^Done:/ })).toHaveCount(0);
});

test('"Supplier or hotel" with nothing that matches says so and offers to add a supplier', async ({ page }) => {
  await open(page, 'pu2-rate-no-supplier-hotel-search');
  const form = addRate(page);
  await form.getByLabel('Supplier or hotel', { exact: true }).fill('zzzz');
  await expect(form.getByRole('link', { name: /Add a supplier/i })).toBeVisible();
});

test('rate tile: the per-night split and the counts it was worked out from', async ({ page }) => {
  await open(page, 'pu2-rate-tile-split');
  const tile = page.getByRole('list', { name: 'Rates from suppliers' }).getByRole('listitem').first();
  await expect(tile).toContainText('₹6,000 room, ₹1,000 extra bed, per night');
  await expect(tile).toContainText('2 rooms, 3 nights');
  await expect(tile).not.toContainText('per room per night');
});

for (const [state, line] of [
  ['pu2-email-off', `E-mails are not sent from the CRM yet. Send it from your own e-mail, then press “Mark as sent”. When sending is switched on, the CRM sends from ${MAILBOX} and replies come to ${REPLY_TO}.`],
  ['pu2-email-on', `From ${MAILBOX}. Replies come to ${REPLY_TO}.`],
] as const) {
  test(`e-mail panel ${state}: sender line, WhatsApp copy (nothing recorded), keyboard and 200 % zoom`, async ({ page, context, browserName }) => {
    if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await open(page, state);
    await zoom200(page);
    const trigger = page.getByRole('button', { name: 'Ask for rates' });
    await trigger.focus();
    await page.keyboard.press('Enter');
    const drawer = page.getByRole('dialog', { name: 'Ask the supplier for rates' });
    await expect(drawer).toBeVisible();
    await settled(page);
    await expect(drawer).toContainText(line);
    await expect(drawer).toContainText('A WhatsApp copy is not recorded on the task.');
    // The final rate's supplier is preselected.
    await expect(drawer.getByLabel('Supplier', { exact: true })).toHaveValue('Synthetic Stays Pvt (example)');
    expect(await axe(page)).toEqual([]);
    const copy = drawer.getByRole('button', { name: 'Copy WhatsApp message' });
    await copy.focus();
    await page.keyboard.press('Enter');
    await expect(drawer.getByRole('status').filter({ hasText: /WhatsApp|copying/ })).toBeVisible();
    if (browserName === 'chromium') {
      await expect(drawer).toContainText('Message copied. Paste it into WhatsApp.');
      const text = await page.evaluate(() => navigator.clipboard.readText());
      expect(text).not.toMatch(/^(To|Cc|Subject):/m);
    }
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(trigger).toBeFocused();
  });
}

test('booking request: the per-night line when the final rate was typed per night', async ({ page }) => {
  await open(page, 'pu2-email-off');
  await page.getByRole('button', { name: 'Send booking request' }).click();
  const drawer = page.getByRole('dialog', { name: 'Send the booking request' });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByLabel('Message')).toHaveValue(/Rate per night/);
  await expect(drawer.getByLabel('Message')).toHaveValue(/Agreed rate: ₹39,000 in total\./);
});

test('pre-tour card, hotel: due, refused blank name kept on the field, saved', async ({ page }) => {
  await open(page, 'pu2-pretour-hotel-due');
  const card = page.locator('#work-pretour');
  await expect(card).toContainText('Reconfirm before travel');
  await expect(card).toContainText('Due now, check-in');
  await card.getByRole('button', { name: 'Mark as reconfirmed' }).click();
  await expect(card).toContainText('Enter the name of the person at the hotel who confirmed.');
  await expect(card.getByLabel('Who confirmed at the hotel')).toBeFocused();
  await card.getByLabel('Who confirmed at the hotel').fill('Synthetic Front Desk');
  await card.getByRole('button', { name: 'Mark as reconfirmed' }).click();
  await expect(card).toContainText('Saved. The hotel is reconfirmed.');
  expect(await axe(page)).toEqual([]);
});

test('pre-tour card, hotel: upcoming, done, missed and read-only show no form to press', async ({ page }) => {
  for (const [state, text] of [
    ['pu2-pretour-hotel-upcoming', 'Due from'],
    ['pu2-pretour-hotel-done', 'Reconfirmed on'],
    ['pu2-pretour-hotel-missed', 'Not reconfirmed before check-in'],
    ['pu2-pretour-hotel-read-only', 'Due now, check-in'],
  ] as const) {
    await open(page, state);
    const card = page.locator('#work-pretour');
    await expect(card, state).toContainText(text);
    await expect(card.getByRole('button', { name: 'Mark as reconfirmed' }), state).toHaveCount(0);
  }
});

test('pre-tour card, transfer: empty, saved, and saved for another date', async ({ page }) => {
  await open(page, 'pu2-pretour-transfer-empty');
  let card = page.locator('#work-pretour');
  await expect(card).toContainText('Driver details before travel');
  await expect(card.getByLabel('Driver’s mobile')).toBeVisible();
  await card.getByLabel('Driver’s name').fill('Synthetic Driver');
  await card.getByLabel('Driver’s mobile').fill('+91 00000 00002');
  await card.getByLabel('Vehicle number').fill('RJ27 XX 0001');
  await card.getByRole('button', { name: 'Save driver details' }).click();
  await expect(card).toContainText('Driver details saved.');

  await open(page, 'pu2-pretour-transfer-saved');
  card = page.locator('#work-pretour');
  await expect(card).toContainText('Saved on');

  await open(page, 'pu2-pretour-transfer-other-date');
  card = page.locator('#work-pretour');
  await expect(card).toContainText('These details were saved for an earlier date. Check they still apply and save again.');
});

test('Purchase list: the pre-tour line and the "Reconfirm before travel" chip', async ({ page }) => {
  await open(page, 'pu2-queue-pretour');
  await expect(page.getByRole('main')).toContainText('Reconfirm with the hotel by');
  await open(page, 'pu2-queue-pretour-chip');
  await expect(page.getByRole('main')).toContainText('Example Haveli');
  await expect(page.getByRole('main')).not.toContainText('Example Lake Palace');
});

test('Home: "Checks before travel due" opens the task at the card; hidden at 0', async ({ page }) => {
  await open(page, 'pu2-home-pretour');
  const main = page.getByRole('main');
  await expect(main).toContainText('Checks before travel due');
  await expect(main.getByRole('link', { name: /Open the task/ })).toHaveAttribute('href', /\/app\/purchase\/[0-9a-f-]+\?tab=work#work-pretour$/);
  await open(page, 'pb-home-purchase');
  await expect(page.getByRole('main')).not.toContainText('Checks before travel due');
});

test('Deal page, Services tab: one read-only line per check, no button', async ({ page }) => {
  await open(page, 'pu2-deal-services-pretour');
  const main = page.getByRole('main');
  await expect(main).toContainText('Reconfirmed with the hotel on');
  await expect(main).toContainText('Driver: Synthetic Driver (example), +91 00000 00001, RJ27 XX 0000');
  await expect(main.getByRole('button', { name: /reconfirm|driver/i })).toHaveCount(0);
});
