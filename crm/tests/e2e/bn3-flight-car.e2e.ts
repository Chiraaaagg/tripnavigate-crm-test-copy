import { expect, test, type Page, type Request } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, axe, cspSuite, open } from './b11-helpers';

/**
 * Batch 4 (BN3) flights and cars on the Book now form, items 04, 05 and 07,
 * through the design-preview gallery (src/app/preview/[state]/bn3-flight-car-states.tsx):
 * the airline search with the code locked in front of the flight number, a
 * number saved earlier in another format kept as it is, the per-day Full trip
 * car with its total line, a whole-trip car saved before and "Enter a rate per
 * day instead", the automatic Airport pickup fill, the drift line with
 * "Update from flight", and the train line. Synthetic view models and
 * stand-in actions that read and write nothing: interaction evidence only.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = ['bn3-flight-car-stay', 'bn3-flight-car-two', 'bn3-flight-car-none'];

accessibilitySuite('BN3 flights and cars: accessibility', STATES);
cspSuite('BN3 flights and cars: production style policy', STATES);

const main = (page: Page) => page.locator('main');
const drawer = (page: Page) => page.getByRole('dialog');

/** A state with no car yet shows the Cars card only after its chip is chosen. */
async function chooseCars(page: Page) {
  await main(page).getByRole('group', { name: 'Choose services' }).getByRole('button', { name: /Cars/ }).click();
}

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

test.describe('Flight drawer: airline and flight number (item 07)', () => {
  test('picking an airline locks its code; the number takes 1 to 4 digits and saves as "AI - 470"', async ({ page }) => {
    await open(page, 'bn3-flight-car-stay');
    await main(page).getByRole('button', { name: 'Add flight' }).click();
    const d = drawer(page);
    await settled(page);
    await page.locator('#ap-from').fill('DEL');
    await page.locator('#ap-from').press('Enter');
    await page.locator('#ap-to').fill('JDH');
    await page.locator('#ap-to').press('Enter');
    await page.locator('#svc-seg-1-date').fill('2026-10-25');
    const airline = d.getByRole('combobox', { name: 'Airline' });
    await expect(airline).toHaveAttribute('placeholder', 'Type the airline or its code');
    await airline.fill('air india');
    const list = d.getByRole('listbox').first();
    await expect(list.getByRole('option').first()).toContainText('Air India');
    await airline.press('ArrowDown');
    await airline.press('Enter');
    await expect(airline).toHaveValue('Air India');
    const digits = d.getByRole('textbox', { name: 'Flight number, digits after AI' });
    await expect(digits).toBeVisible();
    await expect(d.getByText('Code AI comes from the airline. Type 1 to 4 digits.')).toBeVisible();
    // Typed key by key: letters are dropped as typed (the box holds at most 4 digits).
    await digits.pressSequentially('ab4705');
    await expect(digits).toHaveValue('4705');
    await digits.fill('470');
    await expect(digits).toHaveValue('470');
    const bodies = actionBodies(page);
    await d.getByRole('button', { name: 'Save flight' }).click();
    await expect.poll(() => bodies.join('\n')).toContain('AI - 470');
  });

  test('typing the code finds the airline; an airline not in the list keeps the plain box', async ({ page }) => {
    await open(page, 'bn3-flight-car-stay');
    await main(page).getByRole('button', { name: 'Add flight' }).click();
    const d = drawer(page);
    await settled(page);
    const airline = d.getByRole('combobox', { name: 'Airline' });
    await airline.fill('6E');
    await expect(d.getByRole('listbox').first().getByRole('option').first()).toContainText('IndiGo');
    await airline.fill('Synthetic Charter Air');
    // The visible line under the list (the same words are also in the hidden status line).
    await expect(d.getByRole('paragraph').filter({ hasText: 'Not in the list. Keep typing the airline name.' })).toBeVisible();
    await airline.press('Escape');
    await expect(d).toBeVisible();
    const plain = page.locator('#svc-seg-1-flightNo');
    await plain.fill('SC 12A');
    await expect(plain).toHaveValue('SC 12A');
  });

  test('a number saved earlier in another format is kept; clearing it switches to the code and digits', async ({ page }) => {
    await open(page, 'bn3-flight-car-stay');
    await main(page).getByRole('button', { name: 'Edit flight 2' }).click();
    const d = drawer(page);
    await settled(page);
    const no = page.locator('#svc-seg-1-flightNo');
    await expect(no).toHaveValue('211');
    await expect(d.getByText('Saved earlier in another format. It stays as it is unless you change it.')).toBeVisible();
    await no.fill('');
    const digits = d.getByRole('textbox', { name: 'Flight number, digits after 6E' });
    await expect(digits).toBeVisible();
    // Review: the box that replaces it keeps the focus, so typing carries on.
    await expect(digits).toBeFocused();
    await page.keyboard.type('211');
    await expect(digits).toHaveValue('211');
  });

  test('an older "AI 470" opens with the code in front and the digits in the box', async ({ page }) => {
    await open(page, 'bn3-flight-car-stay');
    await main(page).getByRole('button', { name: 'Edit flight 1' }).click();
    await settled(page);
    await expect(drawer(page).getByRole('textbox', { name: 'Flight number, digits after AI' })).toHaveValue('470');
    // Review: saved without touching the airline or the number, the stored text is posted as it was.
    const bodies = actionBodies(page);
    await drawer(page).getByRole('button', { name: 'Save flight' }).click();
    await expect.poll(() => bodies.join('\n')).toContain('AI 470');
    expect(bodies.join('\n')).not.toContain('AI - 470');
  });
});

test.describe('Full trip car priced per day (item 05)', () => {
  test('a per-day car shows days × vehicles × rate and updates as the rate changes', async ({ page }) => {
    await open(page, 'bn3-flight-car-stay');
    await main(page).getByRole('button', { name: 'Edit car 3' }).click();
    const d = drawer(page);
    await settled(page);
    await expect(d.getByLabel(/Our cost per vehicle, per day/)).toBeVisible();
    await expect(d.getByText('Days count the first and the last day.')).toBeVisible();
    await expect(d.getByText(/^2 days × 1 vehicle × .*3,500 = .*7,000$/)).toBeVisible();
    await d.getByLabel(/Our cost per vehicle, per day/).fill('4000');
    await expect(d.getByText(/^2 days × 1 vehicle × .*4,000 = .*8,000$/)).toBeVisible();
    const bodies = actionBodies(page);
    await d.getByRole('button', { name: 'Save car' }).click();
    await expect.poll(() => bodies.join('\n')).toMatch(/rateBasis[^]*day/);
  });

  test('a car saved before stays whole-trip until "Enter a rate per day instead"', async ({ page }) => {
    await open(page, 'bn3-flight-car-stay');
    await main(page).getByRole('button', { name: 'Edit car 2' }).click();
    const d = drawer(page);
    await settled(page);
    await expect(d.getByLabel(/Our cost per vehicle, whole trip/)).toBeVisible();
    await expect(d.getByText('Saved as one amount for the whole trip.')).toBeVisible();
    await d.getByRole('button', { name: 'Enter a rate per day instead' }).click();
    const rate = d.getByLabel(/Our cost per vehicle, per day/);
    await expect(rate).toBeFocused();
    await expect(rate).toHaveValue('');
    await expect(d.getByText('Add the tour dates and the rate to see the total.')).toBeVisible();
    await rate.fill('3500');
    // 26 to 28 October: 3 days × 2 vehicles.
    await expect(d.getByText(/^3 days × 2 vehicles × .*3,500 = .*21,000$/)).toBeVisible();
  });

  test('a new Full trip car without a tour end asks for it once a rate is typed', async ({ page }) => {
    await open(page, 'bn3-flight-car-none');
    await chooseCars(page);
    await main(page).getByRole('button', { name: 'Add car' }).click();
    const d = drawer(page);
    await settled(page);
    await d.getByRole('radio', { name: 'Full trip' }).click();
    await page.locator('#svc-endDate').fill('');
    await d.getByLabel(/Our cost per vehicle, per day/).fill('3500');
    await d.getByLabel('Route').fill('Synthetic City sightseeing');
    await page.locator('#svc-vehicleType').selectOption('Sedan');
    await d.getByRole('button', { name: 'Save car' }).click();
    await expect(d.getByText('Add the tour end date. The cost is worked out per day.')).toBeVisible();
  });
});

test.describe('Airport pickup and drop from the flight (item 04)', () => {
  test('with one outbound and one return flight, a new pickup and a new drop fill at once', async ({ page }) => {
    await open(page, 'bn3-flight-car-stay');
    await main(page).getByRole('button', { name: 'Add car' }).click();
    const d = drawer(page);
    await settled(page);
    await d.getByRole('radio', { name: 'Airport pickup' }).click();
    await expect(page.locator('#svc-pickup')).toHaveValue(/JDH.*AI - 470|JDH.*AI 470/);
    await expect(page.locator('#svc-drop')).toHaveValue('Sample Palace Hotel, Jodhpur');
    await expect(page.locator('#svc-date')).toHaveValue('2026-10-25');
    await expect(page.locator('#svc-pickupTime')).toHaveValue('11:30');
    await expect(page.getByText('Filled from flight 1 and the hotel. Check and change if needed.')).toBeVisible();
    // Every field stays editable.
    await page.locator('#svc-pickup').fill('Synthetic gate 2');
    await expect(page.locator('#svc-pickup')).toHaveValue('Synthetic gate 2');
  });

  test('a drop fills from the return flight with the time 3 hours before it leaves', async ({ page }) => {
    await open(page, 'bn3-flight-car-stay');
    await main(page).getByRole('button', { name: 'Add car' }).click();
    const d = drawer(page);
    await settled(page);
    await d.getByRole('radio', { name: 'Airport drop' }).click();
    await expect(page.locator('#svc-date')).toHaveValue('2026-10-31');
    await expect(page.locator('#svc-pickupTime')).toHaveValue('15:40');
    await expect(page.locator('#svc-drop')).toHaveValue(/JDH/);
  });

  test('two outbound flights: nothing is filled and staff choose', async ({ page }) => {
    await open(page, 'bn3-flight-car-two');
    await chooseCars(page);
    await main(page).getByRole('button', { name: 'Add car' }).click();
    const d = drawer(page);
    await settled(page);
    await d.getByRole('radio', { name: 'Airport pickup' }).click();
    await expect(page.locator('#svc-flightItemId')).toHaveValue('');
    await expect(page.locator('#svc-pickup')).toHaveValue('');
    await expect(page.locator('#svc-pickupTime')).toHaveValue('');
  });

  test('the car list and the drawer say when the flight no longer matches; "Update from flight" fixes it', async ({ page }) => {
    await open(page, 'bn3-flight-car-stay');
    await expect(main(page).getByText('Flight date changed. Open to update.')).toBeVisible();
    await main(page).getByRole('button', { name: 'Edit car 1' }).click();
    const d = drawer(page);
    await settled(page);
    const line = d.getByRole('status').filter({ hasText: /^Flight 1 now lands on / });
    await expect(line).toContainText('at 11:30. This pickup says');
    await expect(line).toContainText('at 09:00.');
    expect(await axe(page)).toEqual([]);
    await d.getByRole('button', { name: 'Update from flight' }).click();
    await expect(page.locator('#svc-date')).toHaveValue('2026-10-25');
    await expect(page.locator('#svc-pickupTime')).toHaveValue('11:30');
    await expect(page.getByText('Updated from the flight. Check and change if needed.')).toBeVisible();
    await expect(d.getByRole('button', { name: 'Update from flight' })).toHaveCount(0);
  });

  test('no flights: the drawer says to add them, or to use Point to point for a train', async ({ page }) => {
    await open(page, 'bn3-flight-car-none');
    await chooseCars(page);
    await main(page).getByRole('button', { name: 'Add car' }).click();
    const d = drawer(page);
    await settled(page);
    await d.getByRole('radio', { name: 'Airport pickup' }).click();
    await expect(d.getByText('Add the flights first and this fills itself. Or type below. For a train, choose Point to point and type the station, date and time.')).toBeVisible();
    await expect(page.locator('#svc-pickup')).toHaveValue('');
  });
});
