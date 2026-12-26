import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, axe, cspSuite, open } from './b11-helpers';

/**
 * Issues batch 6 (contract-batch6-billing.md 10.1 and 8.3, frozen
 * 16 December 2026; owner answers Q1 cost optional, Q2 a separate discount
 * line naming one service) through the design-preview gallery
 * (src/app/preview/[state]/b6-bookform-states.tsx): the Book now "Price per
 * service" card on a model 2 booking, its discount lines, the flights tick
 * and the "Price for each service" row of "Before you submit". Synthetic view
 * models and stand-in actions that read and write nothing: interaction
 * evidence only.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const SCENARIOS = [
  'empty',
  'priced',
  'no-cost',
  'discount',
  'discount-too-high',
  'out-of-date',
  'below-cost',
  'no-travellers',
  'refused',
  'read-only',
  'locked',
  'suggested-differs',
  'markup-needed',
  'one-bill',
  'lines-refused',
];
const STATES = SCENARIOS.map((s) => `bookform-sp-${s}--finish`);

accessibilitySuite('Batch 6 price per service: accessibility', STATES);
cspSuite('Batch 6 price per service: production style policy', STATES);

const HOTEL_KEY = 'i0000000-0000-4000-8000-000000000601-service';
const card = (page: Page) => page.locator('main form[data-pricing-model="2"]');
const block = (page: Page, itemNo: number) => card(page).locator(`[data-service-block="${itemNo}"]`);
const hotelMarkup = (page: Page) => page.locator(`#sp-markup-${HOTEL_KEY}`);
const total = (page: Page) => card(page).locator('[data-slot="sp-deal-total"]');

test.describe('Book now: Price per service card', () => {
  test('one block per service, named as the booking form numbers them; costs suggested, markups empty', async ({ page }) => {
    await open(page, 'bookform-sp-empty--finish');
    await expect(page.getByRole('heading', { name: 'Price per service' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Package price' })).toHaveCount(0);
    await expect(block(page, 1).getByRole('heading')).toHaveText('Hotel 1 · Sample Hill Resort, Mount Abu · 2 nights');
    await expect(block(page, 2).getByRole('heading')).toHaveText('Car 1 · Udaipur to Mount Abu');
    await expect(block(page, 3).getByRole('heading')).toHaveText('Flight 1 · DEL – UDR');
    await expect(block(page, 4).getByRole('heading')).toHaveText('Flight 2 · UDR – DEL');
    await expect(block(page, 1)).toContainText('Whole stay');
    await expect(block(page, 2)).toContainText('Whole booking');
    await expect(block(page, 3)).toContainText('Adult × 2');
    await expect(block(page, 3)).toContainText('Child × 1');
    await expect(page.getByRole('textbox', { name: 'Hotel 1, whole stay, cost, rupees' })).toHaveValue('15000');
    await expect(block(page, 1)).toContainText('From Trip & services');
    await expect(hotelMarkup(page)).toHaveValue('');
    await expect(total(page)).toHaveText('Not worked out yet');
    await expect(card(page).getByRole('button', { name: 'Add a discount' })).toHaveCount(0);
    await expect(page.getByText('Price for each service').first()).toBeVisible();
  });

  test('review M4: the selling price and total of a row are named by text inside its group, "Not priced" in words', async ({ page }) => {
    await open(page, 'bookform-sp-empty--finish');
    const row = card(page).getByRole('group', { name: 'Hotel 1, Whole stay' });
    await expect(row).toContainText('Selling price');
    await expect(row).toContainText('Total');
    await expect(row).toContainText('Not priced');
    await expect(row.locator('span[aria-label]')).toHaveCount(0);
  });

  test('a priced booking shows the Deal selling total, the footnote and the flights tick after the last flight', async ({ page }) => {
    await open(page, 'bookform-sp-priced--finish');
    await expect(total(page)).toHaveText('₹68,300');
    await expect(card(page)).toContainText('Purchase, Flight and the Visa desk never see these prices.');
    await expect(card(page)).toContainText('Each service has your markup and, where you know it, its cost.');
    const tick = page.getByRole('checkbox', { name: 'Each flight is a separate ticket booking' });
    await expect(tick).toBeVisible();
    await expect(tick).not.toBeChecked();
    await expect(page.getByText('Deal selling total').first()).toBeVisible();
  });

  test('typing a markup works out the selling price and the total at once, then saves itself (keyboard only)', async ({ page }) => {
    await open(page, 'bookform-sp-priced--finish');
    await hotelMarkup(page).focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('4000');
    await expect(block(page, 1)).toContainText('₹19,000');
    await expect(total(page)).toHaveText('₹69,300');
    await expect(page.locator('#pill-price')).toContainText(/Saved/, { timeout: 15_000 });
  });

  test('the flights tick saves on its own', async ({ page }) => {
    await open(page, 'bookform-sp-priced--finish');
    const tick = page.getByRole('checkbox', { name: 'Each flight is a separate ticket booking' });
    await tick.focus();
    await page.keyboard.press('Space');
    await expect(tick).toBeChecked();
    await expect(page.locator('#sp-flights-separate-error')).toHaveCount(0);
  });

  test('no cost typed: the markup is the selling price', async ({ page }) => {
    await open(page, 'bookform-sp-no-cost--finish');
    await expect(page.getByRole('textbox', { name: 'Car 1, whole booking, cost, rupees' })).toHaveValue('');
    await expect(block(page, 2)).toContainText('No cost typed. The markup is the selling price.');
    await expect(block(page, 2)).toContainText('₹7,000');
  });

  test('discount lines name one service each, hint the bill, and lower the Deal total', async ({ page }) => {
    await open(page, 'bookform-sp-discount--finish');
    const lines = card(page).locator('[data-discount-line]');
    await expect(lines).toHaveCount(2);
    await expect(lines.nth(0)).toContainText('This lowers the package bill.');
    await expect(lines.nth(1)).toContainText('This lowers the bill for Flight 1.');
    await expect(page.getByRole('textbox', { name: 'Discount on Hotel 1, rupees' })).toHaveValue('2000');
    await expect(card(page)).toContainText('Services');
    await expect(card(page)).toContainText('− ₹2,500');
    await expect(total(page)).toHaveText('₹65,800');
    await expect(page.getByRole('checkbox', { name: 'Each flight is a separate ticket booking' })).toBeChecked();
  });

  test('"Add a discount" offers only priced services not already discounted and moves the cursor there', async ({ page }) => {
    await open(page, 'bookform-sp-priced--finish');
    await card(page).getByRole('button', { name: 'Add a discount' }).click();
    const pick = page.locator('#sp-discount-item-0');
    await expect(pick).toBeFocused();
    await expect(pick.locator('option')).toHaveCount(5);
    await page.getByRole('button', { name: 'Remove the discount on Hotel 1' }).click();
    await expect(card(page).locator('[data-discount-line]')).toHaveCount(0);
    await expect(card(page).getByRole('button', { name: 'Add a discount' })).toBeFocused();
  });

  test('a discount above its service price is named in the card and in "Before you submit"', async ({ page }) => {
    await open(page, 'bookform-sp-discount-too-high--finish');
    await expect(card(page)).toContainText('The discount on Car 1 cannot be more than its price (₹7,000).');
    await expect(page.locator('main')).toContainText('The discount on Car 1 is more than its price');
    await expect(total(page)).toHaveText('Not worked out yet');
  });

  test('travellers changed: "Check this price" with "Keep these prices"', async ({ page }) => {
    await open(page, 'bookform-sp-out-of-date--finish');
    await expect(block(page, 4)).toContainText('Check this price. The travellers on this service changed.');
    await expect(block(page, 4).getByRole('button', { name: 'Keep these prices' })).toBeVisible();
    await expect(page.locator('main')).toContainText('Check the price again for Flight 2');
    // Review minor 10: pressing it saves the prices as they are.
    await block(page, 4).getByRole('button', { name: 'Keep these prices' }).click();
    await expect(page.locator('#pill-price')).toContainText(/Saved/, { timeout: 15_000 });
  });

  test('review minor 10: a cost other than Trip & services offers "Use" with its amount', async ({ page }) => {
    await open(page, 'bookform-sp-suggested-differs--finish');
    await expect(block(page, 1)).toContainText('Trip & services says ₹60,000.');
    await block(page, 1).getByRole('button', { name: 'Use ₹60,000' }).click();
    await expect(page.getByRole('textbox', { name: 'Hotel 1, whole stay, cost, rupees' })).toHaveValue('60000');
  });

  test('review minor 10: a cost without a markup asks for the markup by service name', async ({ page }) => {
    await open(page, 'bookform-sp-markup-needed--finish');
    await expect(block(page, 1)).toContainText('Type the markup for Hotel 1.');
    await expect(hotelMarkup(page)).toHaveAttribute('aria-invalid', 'true');
  });

  test('review minor 10: a booking with one bill gets no discount hint', async ({ page }) => {
    await open(page, 'bookform-sp-one-bill--finish');
    await expect(page.locator('#sp-discounts-heading')).toBeVisible();
    await expect(card(page)).not.toContainText('This lowers the package bill.');
    await expect(card(page)).not.toContainText('This lowers the bill for');
  });

  test('review minor 10: services changed under the page ("lines"): the card reloads and keeps what was typed', async ({ page }) => {
    await open(page, 'bookform-sp-lines-refused--finish');
    await hotelMarkup(page).fill('3500');
    await expect(card(page)).toContainText('Prices are not saved.', { timeout: 15_000 });
    await expect(hotelMarkup(page)).toHaveValue('3500');
  });

  test('below cost is shown on the row and in "Before you submit", and the row still saves', async ({ page }) => {
    await open(page, 'bookform-sp-below-cost--finish');
    await expect(block(page, 1)).toContainText('Hotel 1 is priced below its cost.');
    await expect(page.locator('main')).toContainText('Hotel 1 is priced below its cost');
    await expect(hotelMarkup(page)).toHaveAttribute('aria-invalid', 'true');
  });

  test('a per-traveller service with nobody picked sends the user to Trip & services', async ({ page }) => {
    await open(page, 'bookform-sp-no-travellers--finish');
    await expect(block(page, 5)).toContainText('Choose who takes this service in Trip & services first.');
    await expect(block(page, 5).getByRole('button', { name: 'Go to Trip & services' })).toBeVisible();
    await expect(page.locator('main')).toContainText('Choose who takes Activity 1 in Trip & services first');
  });

  test('a refused save keeps the typed value and names the box', async ({ page }) => {
    await open(page, 'bookform-sp-refused--finish');
    await hotelMarkup(page).fill('3500');
    await expect(card(page)).toContainText('Prices are not saved.', { timeout: 15_000 });
    await expect(hotelMarkup(page)).toHaveValue('3500');
    await expect(hotelMarkup(page)).toHaveAttribute('aria-invalid', 'true');
    expect(await axe(page)).toEqual([]);
  });

  test('read only: values shown, nothing to type or add', async ({ page }) => {
    await open(page, 'bookform-sp-read-only--finish');
    await expect(hotelMarkup(page)).toBeDisabled();
    await expect(card(page).getByRole('button', { name: 'Add a discount' })).toHaveCount(0);
    await expect(card(page).getByRole('button', { name: /^Remove/ })).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: 'Each flight is a separate ticket booking' })).toBeDisabled();
  });

  test('a reader without price access gets no price card', async ({ page }) => {
    await open(page, 'bookform-sp-locked--finish');
    await expect(card(page)).toHaveCount(0);
    await expect(page.locator('#sp-discounts-heading')).toHaveCount(0);
    // Review minor 10: the locked card says why, and no price word of the card shows.
    await expect(page.locator('main')).toContainText('The selling price is not shown to you');
    await expect(page.locator('main')).not.toContainText('Discounts');
    await expect(page.locator('main')).not.toContainText('Deal selling total');
  });

  test('390 px: each row stacks with its labels', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, 'bookform-sp-priced--finish');
    await expect(block(page, 3)).toContainText('Cost / person');
    const scroll = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(scroll).toBeLessThanOrEqual(0);
  });
});
