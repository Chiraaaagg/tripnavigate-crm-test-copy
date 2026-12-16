import { expect, test, type Page, type Request } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, axe, cspSuite, open } from './b11-helpers';

/**
 * Batch 4 (BN3) places on the Book now form, items 01, 03 and 11, through
 * the design-preview gallery (src/app/preview/[state]/bn3-places-states.tsx):
 * City is a search over the city list kept in code, typing still allowed
 * (hotel drawer, Bill To, Add customer, the Accounts customer check), and
 * Room category is a list that keeps a stored value not in it. Synthetic
 * view models and stand-in actions that read and write nothing: interaction
 * evidence only. Saving against a database is the journey suite
 * (bn3-book-now.real.e2e.ts).
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = ['bn3-places-stay', 'bn3-places-billto', 'bn3-places-customer'];

accessibilitySuite('BN3 places: accessibility', STATES);
cspSuite('BN3 places: production style policy', STATES);

const main = (page: Page) => page.locator('main');
const ODD_CITY = 'Sardarpura Jodhpur';

async function settled(page: Page) {
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
}

/** Bodies of the server-action posts the page sends. Only the stand-in service save reads its form, so only its post carries the fields (Next leaves out arguments an action does not use). */
function actionBodies(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (r: Request) => {
    if (r.method() === 'POST' && r.headers()['next-action']) seen.push(r.postData() ?? '');
  });
  return seen;
}

test.describe('Hotel drawer: City search and Room category (items 01 and 03)', () => {
  test('City searches the list; arrows and Enter pick; the plain name is kept', async ({ page }) => {
    await open(page, 'bn3-places-stay');
    await main(page).getByRole('button', { name: 'Add hotel' }).click();
    const d = page.getByRole('dialog', { name: 'Add hotel stay' });
    await settled(page);
    const city = d.getByRole('combobox', { name: 'City' });
    await expect(city).toHaveAttribute('placeholder', 'Type 2 letters to search');
    await city.fill('mount');
    const list = d.getByRole('listbox', { name: 'Matches' }).first();
    await expect(list.getByRole('option', { name: 'Mount Abu' })).toBeVisible();
    await city.press('ArrowDown');
    await city.press('Enter');
    await expect(city).toHaveValue('Mount Abu');
    // A foreign city shows its country beside the name; the value stays the plain name.
    await city.fill('pattaya');
    await expect(list.getByRole('option', { name: 'Pattaya, Thailand' })).toBeVisible();
    await list.getByRole('option', { name: 'Pattaya, Thailand' }).click();
    await expect(city).toHaveValue('Pattaya');
    // An alias finds the city it belongs to.
    await city.fill('allahabad');
    await expect(list.getByRole('option').first()).toHaveAccessibleName('Prayagraj');
    // Escape closes only the list, never the drawer.
    await city.press('Escape');
    await expect(d).toBeVisible();
  });

  test('Tab out of City closes its list, so it never stays open over the next fields (review)', async ({ page }) => {
    await open(page, 'bn3-places-stay');
    await main(page).getByRole('button', { name: 'Add hotel' }).click();
    const d = page.getByRole('dialog', { name: 'Add hotel stay' });
    await settled(page);
    const city = d.getByRole('combobox', { name: 'City' });
    await city.fill('mount');
    await expect(d.getByRole('listbox', { name: 'Matches' }).first().getByRole('option', { name: 'Mount Abu' })).toBeVisible();
    await expect(city).toHaveAttribute('aria-expanded', 'true');
    await city.press('Tab');
    await expect(city).not.toBeFocused();
    await expect(city).toHaveAttribute('aria-expanded', 'false');
    await expect(d.getByRole('option', { name: 'Mount Abu' })).toBeHidden();
    await expect(city).toHaveValue('mount');
  });

  test('a city not in the list can be typed and is saved exactly as typed', async ({ page }) => {
    await open(page, 'bn3-places-stay');
    await main(page).getByRole('button', { name: 'Add hotel' }).click();
    const d = page.getByRole('dialog', { name: 'Add hotel stay' });
    await settled(page);
    const city = d.getByRole('combobox', { name: 'City' });
    await city.fill('Zzsample Village');
    // The visible line under the list (the same words are also in the hidden status line).
    await expect(d.getByRole('paragraph').filter({ hasText: 'Not in the list. Keep typing the city name.' })).toBeVisible();
    await city.press('Escape');
    await d.getByRole('combobox', { name: 'Hotel' }).fill('Sample New Haveli');
    await d.getByRole('combobox', { name: 'Hotel' }).press('Escape');
    await d.getByLabel('Nights').fill('1');
    const bodies = actionBodies(page);
    await d.getByRole('button', { name: 'Save hotel' }).click();
    await expect(d).toHaveCount(0);
    expect(bodies.join('\n')).toContain('Zzsample Village');
  });

  test('a stored city and room category not in the lists open unchanged and save unchanged', async ({ page }) => {
    await open(page, 'bn3-places-stay');
    await main(page).getByRole('button', { name: 'Edit hotel 2' }).click();
    const d = page.getByRole('dialog', { name: 'Edit hotel stay' });
    await settled(page);
    await expect(d.getByRole('combobox', { name: 'City' })).toHaveValue(ODD_CITY);
    const room = d.getByLabel('Room category');
    await expect(room).toHaveValue('Sea view');
    const options = await room.locator('option').allTextContents();
    expect(options).toEqual(['Choose', 'Standard', 'Deluxe', 'Super Deluxe', 'Premium', 'Suite', 'Villa', 'Tent or Camp', 'Other', 'Sea view']);
    const bodies = actionBodies(page);
    await d.getByRole('button', { name: 'Save hotel' }).click();
    await expect(d).toHaveCount(0);
    const body = bodies.join('\n');
    expect(body).toContain(ODD_CITY);
    expect(body).toContain('Sea view');
  });

  test('Room category is optional and a list; a listed value opens chosen', async ({ page }) => {
    await open(page, 'bn3-places-stay');
    await main(page).getByRole('button', { name: 'Edit hotel 1' }).click();
    const d = page.getByRole('dialog', { name: 'Edit hotel stay' });
    await settled(page);
    const room = d.getByLabel('Room category');
    await expect(room).toHaveValue('Deluxe');
    await expect(room.locator('option')).toHaveCount(9);
    await expect(d.getByText('Room category (optional)')).toBeVisible();
    await room.selectOption('');
    await expect(room).toHaveValue('');
    await room.selectOption('Tent or Camp');
    await expect(room).toHaveValue('Tent or Camp');
    expect(await axe(page)).toEqual([]);
  });
});

test.describe('Bill To and Add customer: City search (items 01 and 11)', () => {
  test('Bill To: the typed city opens as stored; the search picks a listed city; State stays a list', async ({ page }) => {
    await open(page, 'bn3-places-billto');
    const bill = main(page).locator('section#billTo');
    const city = bill.getByRole('combobox', { name: 'City' });
    await expect(city).toHaveValue(ODD_CITY);
    await expect(bill.getByLabel('State')).toHaveValue('08');
    await city.fill('jod');
    const list = bill.getByRole('listbox', { name: 'Matches' }).first();
    await expect(list.getByRole('option').first()).toHaveAccessibleName('Jodhpur');
    await city.press('ArrowDown');
    await city.press('Enter');
    await expect(city).toHaveValue('Jodhpur');
    await expect(bill.getByLabel('State')).toHaveValue('08');
    expect(await axe(page)).toEqual([]);
  });

  test('Add customer: City searches the list and keeps typed text', async ({ page }) => {
    await open(page, 'bn3-places-customer');
    await main(page).locator('section#billTo').getByRole('button', { name: 'Add customer' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add customer' });
    await settled(page);
    const city = dialog.getByRole('combobox', { name: 'City' });
    await city.fill('guru');
    await expect(dialog.getByRole('option', { name: 'Gurugram' })).toBeVisible();
    await dialog.getByRole('option', { name: 'Gurugram' }).click();
    await expect(city).toHaveValue('Gurugram');
    await city.fill('Sample Hamlet');
    await expect(dialog.getByRole('paragraph').filter({ hasText: 'Not in the list. Keep typing the city name.' })).toBeVisible();
    await city.press('Escape');
    await expect(dialog).toBeVisible();
    await expect(city).toHaveValue('Sample Hamlet');
    expect(await axe(page)).toEqual([]);
  });

  test('Accounts customer check: the shared customer fields use the same search box', async ({ page }) => {
    await open(page, 'vn-customer-check');
    await main(page).getByRole('button', { name: 'Edit details' }).click();
    const city = main(page).getByRole('combobox', { name: 'City' });
    await expect(city).toBeVisible();
    await expect(city).toHaveAttribute('maxlength', '120');
    expect(await axe(page)).toEqual([]);
  });
});
