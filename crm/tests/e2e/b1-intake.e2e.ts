import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { enforceProductionStylePolicy, LOCAL_NETWORK_ACCESS_OFF, trackViolations } from '../helpers/production-style-policy';

/**
 * B1 intake screen (SCR-INTAKE) and the Deal page services card, through the
 * design preview states (synthetic props; the gallery's stand-in actions).
 * Visual and interaction evidence only: the real journey needs the real-stack
 * suite (b1-journey.real.test.ts).
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const INTAKE_STATES = [
  'intake-synced-only',
  'intake-partially-filled',
  'intake-ready',
  'intake-confirm-dialog',
  'intake-confirm-conflict',
  'intake-created',
  'intake-stage-not-confirmed',
  'intake-refused',
  'intake-assignee',
  'intake-read-only',
  'intake-deal-not-active',
  'intake-no-bitrix-stage',
  'intake-no-version',
  'intake-disabled',
  'intake-not-visible',
  'intake-loading',
];
const DEAL_STATES = ['deal-services-planned', 'deal-services-active', 'deal-services-legacy-hotel', 'deal-services-purchase', 'deal-services-unavailable'];
const ALL = [...INTAKE_STATES, ...DEAL_STATES];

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

test.describe('B1 intake and services: accessibility', () => {
  for (const state of ALL) {
    test(`axe clean at 1440 and 390; one h1; no sideways scroll at 390 and 200% zoom: ${state}`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, state);
      expect(await axe(page)).toEqual([]);
      expect(await page.getByRole('heading', { level: 1 }).count()).toBe(1);

      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, state);
      await noHorizontalScroll(page);
      expect(await axe(page)).toEqual([]);

      await page.setViewportSize({ width: 640, height: 400 });
      await open(page, state);
      await noHorizontalScroll(page);
    });
  }
});

test.describe('B1 intake: structure and wording', () => {
  test('status, stage, owner and next step at the top; one primary action when ready', async ({ page }) => {
    await open(page, 'intake-ready');
    const main = page.locator('main');
    await expect(main).toContainText('Booking details status: Draft · ready to save · version 1');
    await expect(main).toContainText('Bitrix stage: Won - Payment Received · tasks can start');
    await expect(main).toContainText('Sales owner: You');
    await expect(main).toContainText('Who acts next');
    await expect(main).toContainText('That makes 4 internal tasks.');
    await expect(main.getByRole('button', { name: 'Review and save' })).toHaveCount(1);
    // Every status pill carries an icon and a word.
    const pills = main.locator('[data-slot="status-badge"]');
    expect(await pills.count()).toBeGreaterThan(3);
    for (const pill of await pills.all()) {
      await expect(pill.locator('svg')).toHaveCount(1);
      expect((await pill.innerText()).trim().length).toBeGreaterThan(0);
    }
    await expect(main.locator('[data-slot="service-type-pill"]')).toHaveCount(4);
  });

  test('the four sections exist and the source badge says the facts were typed in the CRM', async ({ page }) => {
    await open(page, 'intake-ready');
    for (const name of ['What Bitrix sent', 'Passengers', 'Services sold', 'Before tasks start', 'Customer acceptance proof']) {
      await expect(page.getByRole('region', { name }), name).toBeVisible();
    }
    await expect(page.getByRole('region', { name: 'What Bitrix sent' })).toContainText('Typed in CRM');
    await expect(page.getByRole('region', { name: 'Passengers' })).toContainText('The services need 2 travellers.');
    await expect(page.getByRole('region', { name: 'Services sold' })).toContainText('Service 4');
  });

  test('no draft yet: one primary action "Start the intake draft" and the next step says so', async ({ page }) => {
    await open(page, 'intake-no-version');
    const main = page.locator('main');
    await expect(main.getByRole('button', { name: 'Start booking details' })).toHaveCount(1);
    await expect(main).toContainText('Start the booking details draft, then add the passengers and sold services.');
    await expect(main.getByRole('button', { name: /Save accepted version|Create tasks/ })).toHaveCount(0);
  });

  test('synced-only: nothing typed yet, two blocking items, no primary action', async ({ page }) => {
    await open(page, 'intake-synced-only');
    const main = page.locator('main');
    await expect(main).toContainText('Not started · no services yet');
    await expect(page.getByRole('region', { name: 'Before tasks start' })).toContainText('Blocking: Add at least one service that was sold.');
    await expect(page.getByRole('region', { name: 'Before tasks start' })).toContainText('Blocking: Upload the customer’s acceptance message.');
    await expect(main.getByRole('button', { name: 'Review and save' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Services sold' })).toContainText('No services yet');
  });

  test('partially filled: blocking vs check items with owner, numbered services', async ({ page }) => {
    await open(page, 'intake-partially-filled');
    const checklist = page.getByRole('region', { name: 'Before tasks start' });
    await expect(checklist).toContainText('1 blocking');
    await expect(checklist).toContainText('Blocking: Services need more passengers than you listed. Add the missing names.');
    await expect(checklist).toContainText("Check: A service date is more than 1 day outside the other services' dates. Check it. (service 2)");
    await expect(checklist).toContainText('Check: Visa, passport or train is mentioned. These are on hold, so no task is made.');
    await expect(checklist).toContainText('Sales fixes this');
    await expect(page.locator('main')).toContainText('Draft · needs details');
  });

  test('stage not reached: Bitrix owns the fix and tasks wait', async ({ page }) => {
    await open(page, 'intake-stage-not-confirmed');
    await expect(page.locator('main')).toContainText('Quote sent · waiting for “Won - Payment Received”');
    const checklist = page.getByRole('region', { name: 'Before tasks start' });
    await expect(checklist).toContainText('This Deal is not "Won - Payment Received" in Bitrix yet.');
    await expect(checklist).toContainText('Bitrix (stage)');
  });

  test('created: items are active with task links; nothing is called booked', async ({ page }) => {
    await open(page, 'intake-created');
    const main = page.locator('main');
    await expect(main).toContainText('Saved · tasks created');
    await expect(main).toContainText('1 of 4 confirmed · 1 in progress · 2 not started');
    await expect(main.getByRole('link', { name: 'Open Purchase task' })).toHaveCount(3);
    // Flight build (11.2, lead UI review 5 Nov 2026): a flight item links to the Deal's flight card for Sales
    // ("See the flight details", #deal-flights); only Flight and the branch Manager get "Open the flights".
    await expect(main.getByRole('link', { name: 'Open Flight task' })).toHaveCount(0);
    await expect(main.getByRole('link', { name: /^(Open flight details|Open flights)$/ })).toHaveCount(1);
    // Review E11: the "nothing was created twice" sentence belongs to a repeated press, not to the standing note.
    await expect(main).not.toContainText('Nothing was created twice.');
    await expect(main).toContainText('This booking is already confirmed.');
    await expect(main.getByRole('button', { name: 'Review and save' })).toHaveCount(0);
    await expect(main.getByRole('button', { name: 'Save passengers' })).toHaveCount(0);
    const text = (await main.innerText()).replace(/not booked yet|nothing is booked|Nothing is booked/gi, '');
    expect(text).not.toMatch(/\bhotel is booked\b|\bflight is booked\b/i);
  });

  test('on-hold service types are listed but disabled, with the on-hold text', async ({ page }) => {
    await open(page, 'intake-ready');
    const add = page.getByRole('form', { name: 'Add service' });
    const select = add.getByLabel('What was sold?');
    // B1.1: visa and passport are real service types now; only Train stays on hold (deferred).
    await expect(select).toHaveAccessibleDescription(/Train is not in the CRM yet/);
    const train = select.locator('option', { hasText: 'Train' });
    await expect(train).toHaveCount(1);
    await expect(train).toBeDisabled();
    await expect(train).toContainText('on hold · not handled in the CRM yet');
    await select.selectOption('transfer');
    await expect(add.getByLabel('Route')).toBeVisible();
    await expect(add.getByLabel('Pick-up time')).toHaveAttribute('type', 'time');
    await select.selectOption('flight');
    await expect(add.getByLabel('From (airport code) · segment 1')).toBeVisible();
    await add.getByRole('button', { name: 'Add sector' }).click();
    await expect(add.getByLabel('To (airport code) · segment 2')).toBeVisible();
  });

  test('assignee may edit but not confirm; reader sees facts only and proof hidden', async ({ page }) => {
    await open(page, 'intake-assignee');
    const main = page.locator('main');
    await expect(main).toContainText('You cannot do this on this Deal. Ask the Sales owner or the Manager.');
    await expect(main.getByRole('button', { name: 'Review and save' })).toHaveCount(0);
    await expect(main.getByRole('button', { name: 'Save passengers' })).toHaveCount(1);
    await open(page, 'intake-read-only');
    await expect(page.locator('main').getByRole('button', { name: 'Save passengers' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Customer acceptance proof' })).toContainText('Hidden for your role');
    await expect(page.getByRole('region', { name: 'Customer acceptance proof' })).not.toContainText('No proof uploaded yet.');
    await expect(page.locator('main')).toContainText('Only the Sales owner, assigned Sales or Manager can change it.');
  });

  test('lost deal, disabled switch and not-visible states say so honestly', async ({ page }) => {
    await open(page, 'intake-deal-not-active');
    await expect(page.locator('main')).toContainText('This Deal is lost or rejected in Bitrix.');
    await expect(page.locator('main')).toContainText('Bookings cannot start while this Deal is lost or rejected in Bitrix.');
    await expect(page.locator('main').getByRole('definition').first()).toHaveText('No one');
    await open(page, 'intake-disabled');
    await expect(page.locator('main').getByRole('status')).toContainText('Service items are off for this CRM. Hotel booking on the Deal page works as before.');
    await open(page, 'intake-not-visible');
    await expect(page.locator('main').getByRole('status')).toContainText('This Deal does not exist, or it is not visible to you.');
    await expect(page.locator('main').getByRole('link', { name: 'Back to Deals' })).toBeVisible();
  });

  test('loading announces once with one hidden h1', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page, 'intake-loading');
    const main = page.locator('main');
    await expect(main.getByRole('status')).toHaveText('Loading booking details…');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Booking details');
    expect(await main.locator('[data-slot="skeleton"]').first().evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  });
});

test.describe('B1 intake: forms keep typed work', () => {
  test('a refused save keeps the typed values and names the fields', async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, 'intake-refused');
    // Initial refusal states already name the fields.
    const travellers = page.getByRole('form', { name: 'Passengers' });
    await expect(travellers.getByRole('alert')).toContainText('Some details aren’t valid.');
    // Type, submit to the gallery's refusing action, and the work stays.
    const name = travellers.getByLabel('Full name · passenger 1');
    await name.fill('Synthetic Changed Name');
    await travellers.getByRole('button', { name: 'Add passenger' }).click();
    const second = travellers.getByLabel('Full name · passenger 3');
    await second.fill('');
    await travellers.getByRole('button', { name: 'Save passengers' }).click();
    await expect(travellers.getByRole('alert')).toContainText('Error: Some details aren’t valid. Check the highlighted fields.');
    await expect(name).toHaveValue('Synthetic Changed Name');
    await expect(travellers.getByRole('alert')).toContainText('Passenger 3: add the full name.');
    await expect(second).toHaveAttribute('aria-invalid', 'true');
    await expect(second).toHaveAccessibleDescription(/Passenger 3: add the full name\./);

    const add = page.getByRole('form', { name: 'Add service' });
    await add.getByLabel('What was sold?').selectOption('activity');
    await add.getByLabel('Activity name').fill('Synthetic kayak trip');
    await add.getByLabel('Passengers').fill('2');
    await add.getByRole('button', { name: 'Add service' }).click();
    await expect(add.getByRole('alert')).toContainText('Check these fields:');
    await expect(add.getByRole('alert').getByRole('link', { name: 'Add city.' })).toBeVisible();
    await expect(add.getByRole('alert').getByRole('link', { name: 'Add date.' })).toBeVisible();
    await expect(add.getByLabel('Activity name')).toHaveValue('Synthetic kayak trip');
    await expect(add.getByLabel('City')).toHaveAttribute('aria-invalid', 'true');
    await add.getByRole('alert').getByRole('link', { name: 'Add city.' }).click();
    await expect(add.getByLabel('City')).toBeFocused();
  });

  test('a saved service keeps the draft words: nothing confirmed, nothing booked', async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, 'intake-ready');
    const form = page.getByRole('form', { name: /^Service 2:/ });
    await form.getByLabel('Vehicle type').fill('Tempo traveller');
    await form.getByRole('button', { name: 'Save service' }).click();
    await expect(form.getByRole('status').filter({ hasText: 'Done:' })).toContainText('The draft is not confirmed and nothing is booked.');
    await expect(form.getByLabel('Vehicle type')).toHaveValue('Tempo traveller');
  });
});

test.describe('B1 intake: keyboard path and confirm dialog', () => {
  test('Tab moves through a traveller row, then the dialog traps focus, explains N tasks, and Escape returns focus', async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, 'intake-ready');
    const name = page.getByLabel('Full name · passenger 1');
    await name.focus();
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Type · passenger 1')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Remove traveller 1' })).toBeFocused();

    const trigger = page.getByRole('button', { name: 'Review and save' });
    await trigger.focus();
    // Visible focus: the existing ConfirmDialog trigger keeps the legacy outline (at least 2px).
    expect(parseFloat(await trigger.evaluate((el) => getComputedStyle(el).outlineWidth))).toBeGreaterThanOrEqual(2);
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Save the accepted version and create tasks?' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleDescription(/locks version 1.*creates 4 tasks.*does not book, pay/s);
    await expect(dialog.getByRole('button', { name: 'Go back' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Create tasks' })).toBeFocused();
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press('Tab');
      const inside = await page.evaluate(() => !!document.activeElement?.closest('dialog'));
      const onBody = await page.evaluate(() => document.activeElement === document.body);
      expect(inside || onBody).toBe(true);
    }
    expect(await axe(page)).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('a changed version is reported inside the open dialog with a way to reload', async ({ page }) => {
    await open(page, 'intake-confirm-conflict');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('alert')).toContainText('Someone changed these booking details. Nothing was submitted');
    await expect(dialog.getByRole('link', { name: 'Load latest details' })).toHaveAttribute('href', /\/intake$/);
  });

  test('primary controls are at least 44 px tall', async ({ page }) => {
    await open(page, 'intake-ready');
    for (const name of ['Review and save', 'Save passengers', 'Add service']) {
      const box = await page.getByRole('button', { name }).first().boundingBox();
      expect(box?.height, name).toBeGreaterThanOrEqual(44);
    }
  });
});

test.describe('B1 Deal page: services card', () => {
  test('planned: rows with type, department, owner, state and task link; header progress and Open intake', async ({ page }) => {
    await open(page, 'deal-services-planned');
    const card = page.getByRole('region', { name: 'Services sold' });
    await expect(card.getByRole('listitem')).toHaveCount(4);
    // Declutter DC1: one "With:" line per row (department · who holds the task) and no "Next step" line.
    await expect(card).toContainText('Flight · after the booking is submitted');
    await expect(card).toContainText('Purchase · after the booking is submitted');
    await expect(card).not.toContainText('Next step');
    await expect(card).toContainText('Planned · no task yet');
    await expect(card.getByRole('link', { name: 'Open booking details' })).toHaveCount(5);
    // Batch 1: the progress line sits under the title; "Open intake" lives in the card only (D-06), on the Services and tasks tab.
    // The header progress line and the card come from the same read (Echo M2).
    await expect(page.getByRole('main')).toContainText('0 of 4 confirmed');
    await expect(card).toContainText('4 planned');
    await expect(page.locator('main header').getByRole('link', { name: 'Open booking details' })).toHaveCount(0);
    await expect(card.getByRole('link', { name: 'Open booking details' }).last()).toHaveAttribute('href', /\/intake$/);
    await expect(page.getByRole('navigation', { name: 'Deal sections' }).getByRole('link', { name: 'Services and tasks' })).toHaveAttribute('aria-current', 'page');
  });

  test('active: task links per department and the frozen progress words', async ({ page }) => {
    await open(page, 'deal-services-active');
    const card = page.getByRole('region', { name: 'Services sold' });
    await expect(card).toContainText('1 of 4 confirmed · 1 in progress · 2 not started');
    await expect(card.getByRole('link', { name: 'Open Purchase task' }).first()).toHaveAttribute('href', /\/app\/purchase\//);
    // Flight build (11.2): the flight item links "See the flight details" to the Deal's flight card for Sales
    // (or "Open the flights" to the Flight workspace for Flight and the branch Manager); never the old per-task page.
    const flightLink = card.getByRole('link', { name: /^(Open flight details|Open flights)$/ });
    await expect(flightLink).toHaveAttribute('href', /#deal-flights$|\/app\/flight\/deals\//);
    await expect(card.getByRole('link', { name: 'Open Flight task' })).toHaveCount(0);
    await expect(card).toContainText('Confirmed by supplier');
    await expect(page.locator('main header').getByRole('link', { name: 'Open booking details' })).toHaveCount(0);
  });

  test('legacy hotel deal keeps its hotel panel under the services card', async ({ page }) => {
    await open(page, 'deal-services-legacy-hotel');
    await expect(page.locator('#services-sold')).toBeVisible();
    await expect(page.locator('#hotel-booking')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Services sold' })).toContainText('Booking version 1 · submitted');
  });

  test('Purchase sees its own items only, no travellers, no amount', async ({ page }) => {
    await open(page, 'deal-services-purchase');
    const card = page.getByRole('region', { name: 'Services sold' });
    await expect(card.getByRole('listitem')).toHaveCount(3);
    await expect(card).not.toContainText('Flight · ');
    await expect(page.locator('body')).not.toContainText('₹');
    await expect(card).not.toContainText(/Selling|budget/i);
    await expect(page.locator('#hotel-booking')).toHaveCount(0);
  });

  test('a failed services read never looks like an empty list', async ({ page }) => {
    await open(page, 'deal-services-unavailable');
    const card = page.getByRole('region', { name: 'Services sold' });
    await expect(card).toContainText('Services did not load');
    await expect(card).not.toContainText('No services yet');
    await expect(page.getByRole('main')).not.toContainText(/\d+ of \d+ confirmed/);
  });
});

test.describe('B1 intake: production style policy', () => {
  test('every B1 intake and deal state renders with zero CSP violations and no style attributes', async ({ browser }) => {
    test.setTimeout(180_000);
    const context = await browser.newContext();
    const applied: string[] = [];
    await enforceProductionStylePolicy(context, applied, (url) => ALL.some((s) => url.pathname === `/preview/${s}`));
    const { violations } = await trackViolations(context);
    const page = await context.newPage();
    for (const state of ALL) {
      await open(page, state);
      const html = await (await page.request.get(`/preview/${state}`)).text();
      expect(html.match(/<[a-z][^>]*\sstyle="/gi), `${state}: server-rendered style attributes`).toBeNull();
    }
    expect(applied.length).toBeGreaterThanOrEqual(ALL.length);
    expect(violations).toEqual([]);
    await context.close();
  });
});

test('protected B1 routes redirect to sign-in without a session', async ({ page }) => {
  for (const path of ['/app/deals/d0000000-0000-4000-8000-000000000001/intake', '/app/flight', '/app/admin/workflow']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/sign-in\?next=/);
  }
});
