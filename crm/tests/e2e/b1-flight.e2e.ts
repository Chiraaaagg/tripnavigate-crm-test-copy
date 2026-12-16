import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { enforceProductionStylePolicy, LOCAL_NETWORK_ACCESS_OFF, trackViolations } from '../helpers/production-style-policy';

/**
 * B1 Flight queue and task, Purchase facts per service type, and the admin
 * workflow switches, through the design preview states (synthetic props).
 *
 * Flight build (contract 4 Nov 2026) updates, each marked "Flight build":
 * the queue is grouped per Deal with the columns of contract 11.1; the
 * primary action is "Take these flights"; flight status words are Waiting /
 * In progress · x of y tickets / All tickets confirmed / Done · ticket issued
 * (D10 supersedes DEC-59, so "Confirmed by supplier" must be gone); traveller
 * names are shown to Flight (D7 retires F-04); the conflict text is the
 * frozen task_conflict message. Assertions that still hold are kept.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const FLIGHT_STATES = [
  'flight-queue',
  'flight-queue-empty',
  'flight-queue-loading',
  'flight-task-open',
  'flight-task-mine',
  'flight-task-claim-conflict',
  'flight-task-issued',
  'flight-task-not-found',
];
const PURCHASE_STATES = ['purchase-queue-mixed', 'purchase-task-transfer', 'purchase-task-activity'];
const WORKFLOW_STATES = ['admin-workflow-off', 'admin-workflow-on', 'admin-workflow-refused', 'admin-workflow-changed', 'admin-workflow-no-permission', 'admin-workflow-unavailable'];
const ALL = [...FLIGHT_STATES, ...PURCHASE_STATES, ...WORKFLOW_STATES];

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

test.describe('B1 Flight, Purchase facts and workflow: accessibility', () => {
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

test.describe('B1 Flight queue', () => {
  test('queue: no page description, table with status pills, no selling value or proof', async ({ page }) => {
    await open(page, 'flight-queue');
    const main = page.locator('main');
    // Declutter DC3 (fixes-desks, Flight queue): the page description is removed; the heading is the only text above the table.
    await expect(main).not.toContainText('One row per Deal. Taking a Deal takes all its flights.');
    await expect(main).not.toContainText('Customer prices and proof files are never shown here.');
    await expect(main).not.toContainText('Issue each ticket outside the CRM');
    await expect(main).not.toContainText(/Selling/i);
    await expect(main).not.toContainText(/synthetic-acceptance|\.pdf|Download/i);
    await expect(main).not.toContainText('₹1,84,000');
    // Flight build (11.1): one row per Deal; the caption counts flight rows (wording not frozen).
    const table = page.getByRole('table', { name: /flight/i });
    // R3 (C2): the shared work-queue columns (route and flights under What, travellers under Dates, Who = taken by).
    await expect(table.getByRole('columnheader')).toHaveText(['What', 'Dates', 'Approved budget', 'Status', 'Next step', 'Who', 'Deal']);
    // Flight build: the new grouped-queue fixture (Track C) carries an approved budget of ₹18,000.00 and a "Budget not set" row.
    await expect(table).toContainText('₹18,000.00');
    await expect(table).toContainText('Budget not set');
    // Flight build (D10 supersedes DEC-59): no "Confirmed by supplier" for flights; the old "ticket not recorded" wording is gone.
    await expect(table).not.toContainText('Confirmed by supplier');
    await expect(table).not.toContainText('Ticket issued');
    await expect(table).not.toContainText('ticket not recorded in the CRM');
    await expect(table).toContainText(/In progress · \d+ of \d+ tickets|Waiting|All tickets confirmed|Done · ticket issued/);
    for (const pill of await table.locator('[data-slot="status-badge"]').all()) {
      await expect(pill.locator('svg')).toHaveCount(1);
    }
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Flight tasks' })).toHaveAttribute('aria-current', 'page');
    // Batch 4: link tabs over the same rows (counts from the rows on the page). QU5: New tasks · My tasks · Completed · All.
    const filters = page.getByRole('navigation', { name: 'Flight task filters' });
    // Flight build: the new fixture has two Deals not taken; the queue opens on Not taken (as Purchase and the prototype do).
    await expect(filters.getByRole('link', { name: /^New tasks/ })).toContainText('2');
    await expect(filters.getByRole('link', { name: /^New tasks/ })).toHaveAttribute('aria-current', 'page');
  });

  test('empty queue says the right thing', async ({ page }) => {
    await open(page, 'flight-queue-empty');
    await expect(page.locator('main').getByRole('status')).toContainText('Tasks appear after Sales submits a booking with a flight.');
  });

  test('task page: one primary "Take these flights", facts, no booked claim; conflict and issued states', async ({ page }) => {
    await open(page, 'flight-task-open');
    const main = page.locator('main');
    // Flight build (11.1): the group take is "Take these flights".
    const take = main.getByRole('button', { name: 'Take these flights' });
    await expect(take).toHaveCount(1);
    await expect(main.getByRole('button', { name: 'Take this task' })).toHaveCount(0);
    // Declutter DC3: the take help sentence is gone; with more than one flight the count stays and describes the button.
    await expect(main).not.toContainText('does not issue a ticket');
    await expect(main).toContainText('Takes all 2 flights of this Deal.');
    await expect(take).toHaveAccessibleDescription('Takes all 2 flights of this Deal.');
    const box = await take.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(44);
    // Declutter DC3: the "Internal task…" line is removed.
    await expect(main).not.toContainText('Internal task. Tickets are issued outside the CRM.');
    // Flight build: the old "DEL → IXZ" B1 fixture is retired; flight-task-open is now the new workspace (not taken).
    await expect(main).toContainText('JDH → BOM → GOI');
    // Flight build (D7): real traveller names are shown to Flight; the F-04 sentence is retired.
    await expect(main).not.toContainText('Traveller names are not shown to the Flight team in this version.');
    await expect(main).not.toContainText(/Selling/i);
    await open(page, 'flight-task-claim-conflict');
    // Flight build (6.3): the new workspace shows the frozen task_conflict message after the take is refused (the
    // preview action answers task_conflict), instead of rendering the alert up front.
    await page.locator('main').getByRole('button', { name: 'Take these flights' }).click();
    await expect(page.locator('main').getByRole('alert')).toContainText('Another Flight colleague took these flights first.');
    await open(page, 'flight-task-issued');
    // Flight build (D10): done reads "Done · ticket issued"; DEC-59's supplier-confirmation wording is gone.
    await expect(page.locator('main')).toContainText('Done · ticket issued');
    await expect(page.locator('main')).not.toContainText('Confirmed by supplier');
    await expect(page.locator('main')).not.toContainText('Supplier confirmation recorded');
    await expect(page.locator('main')).toContainText('Nothing waiting.');
    // The old "No payment, bill or invoice was created by the CRM." line no longer holds (D2: flight payments are recorded in the CRM).
    await expect(page.locator('main')).not.toContainText('costs are locked');
    await open(page, 'flight-task-not-found');
    // Flight build (6.3): the workspace's not-found state uses the frozen not_found message.
    await expect(page.locator('main').getByRole('status')).toContainText('This item is no longer available. Reload the page.');
  });

  test('Flight nav link only for Flight viewers', async ({ page }) => {
    await open(page, 'flight-queue');
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Flight tasks' })).toHaveCount(1);
    await open(page, 'purchase-queue-mixed');
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Flight tasks' })).toHaveCount(0);
  });
});

test.describe('B1 Purchase: service type and facts per type', () => {
  test('queue shows a service column with the type pill and the title; no selling value', async ({ page }) => {
    await open(page, 'purchase-queue-mixed');
    const main = page.locator('main');
    const table = page.getByRole('table', { name: '3 tasks' });
    // R3 queue pattern: the first column is "What" (type pill above the title); "Stay" became "Dates".
    await expect(table.locator('th').first()).toHaveText('What');
    await expect(table).toContainText('Transfer or cab');
    await expect(table).toContainText('Activity');
    await expect(table).toContainText('Airport to jetty, both ways');
    // A transfer row never shows hotel facts (nights, rooms); it used to say "Not a hotel" in the Stay column.
    await expect(table.getByRole('row').filter({ hasText: 'Airport to jetty, both ways' })).not.toContainText(/\bnights?\b|\brooms?\b/);
    await expect(main).not.toContainText(/Selling/i);
    await expect(main).not.toContainText('₹1,84,000');
  });

  test('transfer and activity tasks show their own facts block, never hotel fields', async ({ page }) => {
    await open(page, 'purchase-task-transfer');
    const main = page.locator('main');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Airport to jetty, both ways');
    await expect(main).toContainText('Transfer or cab task');
    const facts = page.getByRole('region', { name: 'Transfer or cab details' });
    await expect(facts).toContainText('Route');
    await expect(facts).toContainText('Pick-up time');
    await expect(facts).toContainText('10:30');
    await expect(main).not.toContainText('Check-in');
    await expect(main).not.toContainText(/Selling/i);
    await open(page, 'purchase-task-activity');
    await expect(page.getByRole('region', { name: 'Activity details' })).toContainText('Synthetic scuba trial dive');
    await expect(page.getByRole('region', { name: 'Activity details' })).toContainText('Both are first-time divers.');
    await expect(page.locator('main')).toContainText('Approved budget');
    // A budget never entered (stored as 0) is not an approved ₹0.00.
    await expect(page.getByRole('region', { name: 'Travellers and budget' })).toContainText('Budget not set');
    await expect(page.locator('main')).not.toContainText('₹0.00');
    await open(page, 'purchase-queue-mixed');
    await expect(page.getByRole('table', { name: '3 tasks' })).toContainText('Budget not set');
    await expect(page.getByRole('table', { name: '3 tasks' })).not.toContainText('₹0.00');
  });

  test('the legacy hotel task and queue are unchanged (existing states still pass their words)', async ({ page }) => {
    await open(page, 'purchase-queue');
    await expect(page.getByRole('table', { name: '3 hotel tasks' })).toContainText('₹45,000.00');
    await open(page, 'purchase-task-open');
    await expect(page.getByRole('region', { name: 'Stay' })).toContainText('Check-in');
    // Declutter DC3 (Purchase task header): the "Internal task — …" line is removed, and (integration, fixes-desks.md
    // "Take text") so is the take help sentence; the Take button stays.
    await expect(page.locator('main')).not.toContainText('Internal task');
    await expect(page.locator('main')).not.toContainText('Shows colleagues you are handling it');
    await expect(page.getByRole('button', { name: 'Take this task' })).toBeVisible();
  });
});

test.describe('B1 admin workflow switches (Batch 4: Settings · Features)', () => {
  test('every switch named, state in words, the approval line in each confirm dialog (R1: no longer on the page), one confirm dialog with an optional reason (R1, D9)', async ({ page }) => {
    await open(page, 'admin-workflow-off');
    const main = page.locator('main');
    // The approval line once in Settings: R1 moved it from each area page to the Overview and into every confirm dialog.
    await expect(main).not.toContainText('Live changes need the owner’s APPROVE first; write it in the reason.');
    await expect(main.locator('#feature-switches [data-slot="setting-row"]').filter({ hasText: 'APPROVE first' })).toHaveCount(0);
    await expect(main).not.toContainText('off by default');
    // DEC-54: no text claims that switching off restores the previous behaviour.
    await expect(main).not.toContainText('restores the previous behaviour');
    const rows = page.locator('#feature-switches [data-slot="setting-row"]');
    // Deals work filters (20261211000100), phone search (20261211000200) and staff walkthrough (20261211000300) follow the earlier
    // switches, then the three declutter change-over switches (20261214000100). Declutter (DC6): Referral drafts has no row and
    // the prefill switch is "Fill new bookings from Bitrix". Issues batch 3 (20261218000100): Supplier payment approval.
    // Issues batch 6 (contract 10.5, 20261221000100): Price per service and Sales sends hotel voucher are last.
    await expect(rows).toHaveText([/Book now \(service list\)/, /Count of won deals with no booking \(on Home\)/, /Visa and passport tasks/, /Fill new bookings from Bitrix/, /Work filters on the Deals list/, /Search by mobile number/, /Staff walkthrough/, /One approval per package/, /Payments made tracking/, /One-person payment check/, /Supplier payment approval/, /Price per service/, /Sales sends hotel voucher/]);
    for (const key of ['service_items_enabled', 'intake_prompt_enabled']) {
      const row = page.locator(`[data-slot="setting-row"][data-key="${key}"]`);
      await expect(row).toContainText('State: Off');
      const change = row.getByRole('button', { name: /^Change / });
      await change.click();
      // One confirm dialog that switches to the other state (no On/Off choice), Cancel focused first.
      const dialog = page.getByRole('alertdialog', { name: /^Turn .+ on\?$/ });
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await expect(dialog.getByRole('radio')).toHaveCount(0);
      await expect(dialog).toContainText('Changing this in the live CRM needs the owner’s APPROVE first. Write it in the reason.');
      // Book now (service list) starts real department work: its reason stays required (lead ruling on Q1); the count's is optional (D9).
      await expect(dialog.getByLabel('Why are you changing it?')).toHaveAccessibleDescription(key === 'service_items_enabled' ? /10 to 500 characters/ : /Leave it empty, or write 10 to 500 characters/);
      await expect(dialog.getByRole('button', { name: /^Turn .+ on$/ })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(change).toBeFocused();
    }
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Features' })).toHaveAttribute('aria-current', 'page');
  });

  test('a refused change keeps the dialog and the typed reason; a saved change is announced', async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, 'admin-workflow-refused');
    const row = page.locator('[data-slot="setting-row"][data-key="service_items_enabled"]');
    await row.getByRole('button', { name: 'Change Book now (service list)' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Turn Book now (service list) on?' });
    await dialog.getByLabel('Why are you changing it?').fill('Owner approved the pilot (synthetic).');
    await dialog.getByRole('button', { name: 'Turn Book now (service list) on' }).click();
    // The refusal keeps the dialog open with the typed reason.
    await expect(dialog.getByRole('alert')).toContainText('Only a Super Admin can change this. Nothing was changed.');
    await expect(dialog.getByLabel('Why are you changing it?')).toHaveValue('Owner approved the pilot (synthetic).');
    await expect(dialog.getByRole('button', { name: 'Turn Book now (service list) on' })).toBeVisible();
    await open(page, 'admin-workflow-changed');
    const count = page.locator('[data-slot="setting-row"][data-key="intake_prompt_enabled"]');
    await expect(count).toContainText('State: On');
    await count.getByRole('button', { name: /^Change / }).click();
    const d2 = page.getByRole('alertdialog');
    await d2.getByLabel('Why are you changing it?').fill('Owner approved hiding the count (synthetic).');
    await d2.getByRole('button', { name: 'Turn Count of won deals with no booking (on Home) off' }).click();
    await expect(d2).toHaveCount(0);
    await expect(count.getByRole('status')).toContainText('is now off. Recorded with your name and reason.');
  });

  test('no permission and unavailable states never look like "off"', async ({ page }) => {
    await open(page, 'admin-workflow-no-permission');
    await expect(page.locator('main').getByRole('status')).toContainText('Only a Super Admin or staff who manage the Bitrix connection can open Features.');
    await expect(page.locator('main').getByRole('radio')).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true })).toHaveCount(0);
    await open(page, 'admin-workflow-unavailable');
    await expect(page.locator('main')).toContainText('Nothing is assumed on or off.');
    // Echo-B L1: an unreadable page shows no switch state at all (no On, no Off) and no rows.
    await expect(page.locator('main')).not.toContainText(/State: (On|Off)/i);
    await expect(page.locator('main [data-slot="setting-row"]')).toHaveCount(0);
  });
});

test.describe('B1 Flight and workflow: production style policy', () => {
  test('every state renders with zero CSP violations and no server-rendered style attributes', async ({ browser }) => {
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
    expect(violations).toEqual([]);
    await context.close();
  });
});
