import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';

/**
 * Flight build (contract 4 Nov 2026), Track D: the flight preview states of
 * the design gallery (crm/src/app/preview/[state], synthetic props, Track C)
 * against the contract's screen rules (11, 12.3):
 *   - axe (WCAG 2.2 AA tags) at 1280 px and 375 px, one h1, no sideways
 *     scroll at 375 px (itinerary header and Confirm tickets popup included)
 *     and at 200% zoom (640 px wide);
 *   - prototype bugs absent: "AI AI 470" (airline code once), "Confirmed by
 *     supplier", the retired F-04 sentence, "costs are locked", amounts in
 *     History, sector numbers in the done dialog, Sales "Open Flight task"
 *     dead link, a short ticket range;
 *   - the Confirm tickets popup is at most min(76rem, 100vw - 2rem) wide.
 *
 * The state names are not frozen by the contract, so they are discovered
 * from the preview sources: every quoted state id containing "flight". The
 * suite skips (with that reason) until Track C has added them.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const PREVIEW_DIR = join(import.meta.dirname, '..', '..', 'src', 'app', 'preview', '[state]');
/** Pre-build B1 states, covered (and updated) in b1-flight.e2e.ts. */
const LEGACY = new Set(['flight-queue', 'flight-queue-empty', 'flight-queue-loading', 'flight-task-open', 'flight-task-mine', 'flight-task-claim-conflict',
  'flight-task-issued', 'flight-task-not-found']);

function discoverStates(): string[] {
  const found = new Set<string>();
  for (const file of readdirSync(PREVIEW_DIR)) {
    if (!/\.(tsx?|ts)$/.test(file)) continue;
    const text = readFileSync(join(PREVIEW_DIR, file), 'utf8');
    for (const m of text.matchAll(/['"`]([a-z0-9]+(?:-[a-z0-9]+)*)['"`]/g)) {
      const id = m[1]!;
      // Accounts-phase states (acc-*, e.g. acc-id-proofs-flight-only) are fragments checked by tests/e2e/acc-screens.e2e.ts.
      if (/(^|-)flight(-|$)/.test(id) && id.split('-').length >= 2 && !LEGACY.has(id) && !id.startsWith('acc-')) found.add(id);
    }
  }
  return [...found].sort();
}
const STATES = discoverStates();

async function open(page: Page, state: string): Promise<boolean> {
  const response = await page.goto(`/preview/${state}`, { waitUntil: 'networkidle' });
  return response?.status() === 200;
}
async function axe(page: Page) {
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  return results.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`);
}
async function noHorizontalScroll(page: Page, label: string) {
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(sw, `${label}: scrollWidth ${sw} > clientWidth ${cw}`).toBeLessThanOrEqual(cw);
}

test.describe('Flight build preview states', () => {
  test.skip(STATES.length === 0, 'No Flight build preview states yet (Track C adds them under src/app/preview/[state]).');

  for (const state of STATES) {
    test(`${state}: axe at 1280 and 375, one h1, no sideways scroll at 375 and 200% zoom, prototype bugs absent`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width: 1280, height: 900 });
      // An id that is not a preview state (a constant that happens to contain "flight") answers 404: skip it.
      test.skip(!(await open(page, state)), `${state} is not a preview state`);
      expect(await axe(page), `${state} @1280`).toEqual([]);
      // One h1. A modal dialog open on first paint (acc2/acc3 dialog and refusal states) hides the page behind it
      // from assistive tech, as it should; the page's h1 is then counted in the document, and the dialog has its title.
      const modal = await page.getByRole('dialog').count();
      if (modal) {
        expect(await page.locator('h1').count(), `${state}: one h1 behind the open dialog`).toBe(1);
        await expect(page.getByRole('dialog').getByRole('heading').first()).toBeVisible();
      } else expect(await page.getByRole('heading', { level: 1 }).count()).toBe(1);
      const main = page.locator('main');
      const text = (await main.innerText()).replace(/\s+/g, ' ');
      // 12.3: airline code once ("AI 470", never "AI AI 470").
      expect(text, 'airline code printed twice').not.toMatch(/\b([A-Z][A-Z0-9]|[0-9][A-Z]) \1 ?\d{1,4}\b/);
      // D10: DEC-59 wording superseded; D7: F-04 retired; done dialog makes no "costs are locked" claim.
      expect(text).not.toContain('Confirmed by supplier');
      expect(text).not.toContain('Traveller names are not shown to the Flight team');
      expect(text).not.toMatch(/costs are locked/i);
      // Sales has no dead "Open Flight task" link (singular, to one task; Home's "Open Flight tasks" queue links are fine).
      expect(await page.getByRole('link', { name: /^Open Flight task\b(?!s)/i }).count()).toBe(0);
      // No fares in History (fixes FV:800 vs FV:2208).
      if (/history/.test(state)) expect(text, 'amounts in History').not.toMatch(/₹\s?\d/);
      // Ticket ranges show full numbers on both ends.
      for (const m of text.matchAll(/(\d{3}-?\d{6,})\s?–\s?(\S+)/g)) expect(m[2]!.replace(/\D/g, '').length, `range ${m[0]}`).toBeGreaterThanOrEqual(10);
      // Done dialog: no sector numbers ("Sector 1", "S1").
      if (/done|finish/.test(state)) expect(text).not.toMatch(/\bSector \d+\b/);
      // 12.3: time boxes accept 8 characters ("07:05 pm"; the prototype's maxlength was 7). Checked per state here
      // (a separate test looping every state ran past the 30 s default timeout).
      for (const input of await page.locator('input[name*="ime" i], input[aria-label*="time" i]').all()) {
        const max = await input.getAttribute('maxlength');
        if (max !== null) expect(Number(max), `${state} time box maxlength`).toBeGreaterThanOrEqual(8);
      }
      // Popup width: min(76rem, 100vw - 2rem).
      for (const dialog of await page.getByRole('dialog').all()) {
        const box = await dialog.boundingBox();
        if (box) expect(box.width).toBeLessThanOrEqual(Math.min(76 * 16, 1280 - 32) + 1);
      }

      await page.setViewportSize({ width: 375, height: 812 });
      await open(page, state);
      await noHorizontalScroll(page, `${state} @375`);
      expect(await axe(page), `${state} @375`).toEqual([]);
      for (const dialog of await page.getByRole('dialog').all()) {
        const box = await dialog.boundingBox();
        if (box) expect(box.width, `${state} dialog @375`).toBeLessThanOrEqual(375 - 32 + 1);
      }
      // 200% zoom of a 1280 px window = 640 CSS px.
      await page.setViewportSize({ width: 640, height: 450 });
      await open(page, state);
      await noHorizontalScroll(page, `${state} @200%`);
    });
  }

  test('Mark flight done: the dialog starts on Cancel, has the frozen text, no sector numbers, and returns focus', async ({ page }) => {
    // Flight build (11.1 Finish this flight; lead UI review 5 Nov 2026: the confirm dialog opens focused on Cancel).
    test.skip(!STATES.includes('flight-ws-ready'), 'No flight-ws-ready preview state.');
    await open(page, 'flight-ws-ready');
    const trigger = page.locator('main').getByRole('button', { name: 'Mark flight done' });
    await trigger.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(dialog).toContainText('Sales and Accounts see that the tickets are issued. Ticket details stay correctable with a reason.');
    await expect(dialog).not.toContainText(/costs are locked/i);
    await expect(dialog).not.toContainText(/\bSector \d+\b/);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('Approvals: flight fares sit in "Costs above budget" without a Purchase supplier link', async ({ page }) => {
    // Flight build (lead UI review 5 Nov 2026; Track B 0280: flight-only suppliers are not on the Purchase supplier pages).
    // Declutter DC5: fares are rows of the "Costs above budget" table (Request · Deal · Amount · Decision).
    test.skip(!STATES.includes('flight-approvals'), 'No flight-approvals preview state.');
    await open(page, 'flight-approvals');
    const main = page.locator('main');
    const costs = main.locator('section[data-group="costs"]');
    await expect(costs.getByRole('heading', { level: 3, name: /^Costs above budget/ })).toBeVisible();
    await expect(costs.getByRole('table')).toBeVisible();
    await expect(costs.getByRole('link', { name: 'Flight fares' }).first()).toBeVisible();
    await expect(costs).toContainText(/₹[0-9,]+\.[0-9]{2} above budget/);
    expect(await main.locator('a[href*="/app/purchase/suppliers"]').count(), 'no Purchase supplier link for flight-only suppliers').toBe(0);
  });

  test('edit rows exist only for the Flight assignee (no edit row in read-only states)', async ({ page }) => {
    test.setTimeout(120_000);
    const readOnly = STATES.filter((s) => /manager|sales|read-only|readonly|not-taken|other/.test(s));
    test.skip(readOnly.length === 0, 'No read-only flight states found by name.');
    for (const state of readOnly) {
      if (!(await open(page, state))) continue;
      expect(await page.getByRole('button', { name: /^(Alternate|Fill missing details|\+ Add sector|Save sectors)$/ }).count(), state).toBe(0);
    }
  });

  test('one money rule (D4): a fare typed as "₹100" is refused, the typed text stays, and the refusal names the box', async ({ page }) => {
    test.skip(!STATES.includes('flight-ws-popup-within'), 'No flight-ws-popup-within preview state.');
    await open(page, 'flight-ws-popup-within');
    await page.getByRole('checkbox', { name: /^Select .* for Confirm tickets$/ }).first().check();
    await page.locator('main').getByRole('button', { name: /^Confirm tickets/ }).first().click();
    const popup = page.getByRole('dialog');
    await expect(popup).toBeVisible();
    const basic = popup.getByLabel('Basic amount', { exact: true }).first();
    await basic.fill('₹100');
    await popup.getByRole('button', { name: 'Confirm tickets', exact: true }).click();
    await expect(popup.getByRole('alert')).toContainText(/Basic amount: a whole rupee amount \(paise allowed\), not negative\./);
    await expect(basic).toHaveValue('₹100');
    await expect(basic).toHaveAttribute('aria-invalid', 'true');
  });
});

/**
 * UX redesign R3 (C2): the Flight queue in the shared work-queue pattern
 * (design plan 1.2). Pill tabs with counts, one toolbar row (search, filter
 * chips, sort), rows What · Dates · Approved budget · Status · Next step ·
 * Who · Deal with one row button, and every old address (`?show=`, Home's
 * `?show=mine&only=…`) still giving the same rows.
 */
test.describe('Flight queue (R3 work-queue pattern)', () => {
  const dealsInOrder = async (page: Page) =>
    (await page.getByRole('region', { name: 'Flight tasks table' }).locator('tbody tr').allInnerTexts()).map((t) => /SYN-JOD-\d+/.exec(t)?.[0]);

  test('columns, one row button where the viewer can act, and the money fence', async ({ page }) => {
    await open(page, 'flight-queue-all');
    const table = page.getByRole('region', { name: 'Flight tasks table' });
    await expect(table.getByRole('columnheader')).toHaveText(['What', 'Dates', 'Approved budget', 'Status', 'Next step', 'Who', 'Deal']);
    // Your own flights: "Continue" opens the Work tab of the Deal's flights.
    const mine = table.getByRole('row').filter({ hasText: 'SYN-JOD-901' });
    await expect(mine.getByRole('link', { name: /^Continue/ })).toHaveAttribute('href', /\/app\/flight\/deals\/[^?]+\?tab=work$/);
    // Not taken and takeable (declutter DC3, fixes-desks Flight queue): one "Take" press takes the Deal's flights
    // and opens their Work tab; the button names the Deal for screen readers.
    const open902 = table.getByRole('row').filter({ hasText: 'SYN-JOD-902' });
    await expect(open902.getByRole('button', { name: 'Take flights of SYN-JOD-902' })).toHaveCount(1);
    await expect(open902.getByRole('link', { name: /^Review and take/ })).toHaveCount(0);
    // A colleague's flights: who works on them, no row button.
    const colleague = table.getByRole('row').filter({ hasText: 'SYN-JOD-904' });
    await expect(colleague).toContainText('Synthetic Flight Colleague works on these flights');
    await expect(colleague.getByRole('link', { name: /^(Continue|Review and take)/ })).toHaveCount(0);
    await expect(colleague.getByRole('button', { name: /^Take/ })).toHaveCount(0);
    // One status badge per row (icon and words); the other facts are plain words.
    for (const row of await table.locator('tbody tr').all()) await expect(row.locator('[data-slot="status-badge"]')).toHaveCount(1);
    await expect(table).not.toContainText(/Selling|margin|receipt/i);
    // DC3: payments are recorded on the Work tab, so the queue no longer flags "Payment needed".
    await expect(page.locator('main')).not.toContainText('Payment needed');
  });

  test('old addresses: the tabs and Home chips keep their exact links', async ({ page }) => {
    await open(page, 'flight-queue-mine');
    const tabs = page.getByRole('navigation', { name: 'Flight task filters' });
    // QU5: the tabs are named New tasks, My tasks, Completed and All; the addresses are the old ones.
    await expect(tabs.getByRole('link', { name: /^New tasks/ })).toHaveAttribute('href', '/app/flight?show=not_taken');
    await expect(tabs.getByRole('link', { name: /^My tasks/ })).toHaveAttribute('href', '/app/flight?show=mine');
    await expect(tabs.getByRole('link', { name: /^Completed/ })).toHaveAttribute('href', '/app/flight?show=completed');
    await expect(tabs.getByRole('link', { name: /^All/ })).toHaveAttribute('href', '/app/flight?show=all');
    const chips = page.getByRole('navigation', { name: 'Show only' });
    await expect(chips.getByRole('link', { name: /^Ready to mark done/ })).toHaveAttribute('href', '/app/flight?show=mine&only=ready');
    await expect(chips.getByRole('link', { name: /^Booking changed/ })).toHaveAttribute('href', '/app/flight?show=mine&only=booking_changed');
    // DC3: no "Payment needed" chip (the old `&only=payment` address still parses, it is just not offered).
    await expect(chips.getByRole('link', { name: /^Payment/ })).toHaveCount(0);
    await open(page, 'flight-queue-mine-decisions');
    const current = page.getByRole('navigation', { name: 'Show only' }).getByRole('link', { name: /^Change decisions to see/ });
    await expect(current).toHaveAttribute('aria-current', 'page');
    // Pressing the current chip again clears it and keeps the tab.
    await expect(current).toHaveAttribute('href', '/app/flight?show=mine');
    expect(await dealsInOrder(page)).toEqual(['SYN-JOD-901']);
  });

  test('search, chip and sort narrow and order the rows already on the page', async ({ page }) => {
    await open(page, 'flight-queue-search');
    expect(await dealsInOrder(page)).toEqual(['SYN-JOD-901']);
    await expect(page.getByRole('region', { name: 'Flight tasks table' })).toContainText('(of 4 on this tab)');
    await expect(page.getByRole('search', { name: /flight tasks/ }).getByLabel('Search flight tasks')).toHaveValue('goi');
    // A chip narrows the Mine tab (as before R3, review P3-5).
    await open(page, 'flight-queue-chip');
    expect(await dealsInOrder(page)).toEqual(['SYN-JOD-901']);
    // Soonest travel first by default; dateless rows last in both directions.
    await open(page, 'flight-queue-all');
    expect(await dealsInOrder(page)).toEqual(['SYN-JOD-904', 'SYN-JOD-901', 'SYN-JOD-902', 'SYN-JOD-903']);
    await open(page, 'flight-queue-sort-latest');
    expect(await dealsInOrder(page)).toEqual(['SYN-JOD-902', 'SYN-JOD-901', 'SYN-JOD-904', 'SYN-JOD-903']);
  });

  test('nothing matches: says so politely and offers the way back to the tab', async ({ page }) => {
    await open(page, 'flight-queue-no-match');
    const status = page.locator('main').getByRole('status').filter({ hasText: 'Nothing matches' });
    await expect(status).toBeVisible();
    await expect(status.getByRole('link', { name: 'Clear search and filter' })).toHaveAttribute('href', '/app/flight?show=all');
  });

  test('branch Manager: New tasks · Completed · All keeping the search, no row buttons, search still works', async ({ page }) => {
    await open(page, 'flight-queue-manager-search');
    // Issues batch 5 (QU5, contract 4.1): the branch Manager gets tabs for the first time, without My tasks; each keeps the search.
    const tabs = page.getByRole('navigation', { name: 'Flight task filters' });
    await expect(tabs.getByRole('link')).toHaveText([/^New tasks/, /^Completed/, /^All/]);
    for (const link of await tabs.getByRole('link').all()) await expect(link).toHaveAttribute('href', /[?&]q=/);
    expect(await dealsInOrder(page)).toEqual(['SYN-JOD-904']);
    await open(page, 'flight-queue-manager');
    await expect(page.locator('main').getByRole('link', { name: /^(Continue|Review and take)/ })).toHaveCount(0);
    await expect(page.locator('main').getByRole('button', { name: /^Take/ })).toHaveCount(0);
  });

  test('390 px: rows stack as labelled cards and the row button is full width', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, 'flight-queue-all');
    await noHorizontalScroll(page, 'flight-queue-all @390');
    const button = page.getByRole('region', { name: 'Flight tasks table' }).getByRole('link', { name: /^Continue/ }).first();
    const [box, cell] = await Promise.all([button.boundingBox(), button.locator('xpath=ancestor::td').boundingBox()]);
    expect(box && cell && box.width).toBeGreaterThan((cell?.width ?? 0) * 0.6);
  });
});
