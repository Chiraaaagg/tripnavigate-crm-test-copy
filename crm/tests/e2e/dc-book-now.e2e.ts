import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { noHorizontalScroll, open } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Book now declutter (slice DC2, 3 December 2026; build contract section 7;
 * fixes-booknow.md items 2 and "Step bar"): the "Before you submit" list in
 * every checklist state the preview gallery has, and where each row puts the
 * cursor. Synthetic view models and stand-in actions only (no database).
 *
 * A to-do row is a button: it opens the row's step and focuses the field the
 * row's focus anchor names (data-focus-target on a hidden span with the
 * contract's id); only when that anchor is not on the page does it fall back
 * to the card's heading. A done row is not a button and says "done" to screen
 * readers. The step bar marks a step complete, flight details to add, or not
 * finished, in words as well as with an icon.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

// Every scenario with an editable draft (read-only has no fields to focus).
const SCENARIOS = [
  'v2', 'v2-nocopy', 'v2-quote', 'v2-empty', 'empty', 'owner', 'gaps', 'refused', 'no-price', 'verified', 'legacy', 'auto',
  'vn-deal', 'vn-gaps', 'vn-nodeal', 'vn-billto', 'vn-billto-picked', 'flight-only', 'revision', 'revision-ready',
] as const;

const STEP_OF: Record<string, 'travellers' | 'stay' | 'finish'> = {
  passengers: 'travellers', 'id-proofs': 'travellers', services: 'stay', 'package-price': 'finish', 'separate-prices': 'finish',
  'bill-to': 'finish', 'payment-plan': 'finish', 'customer-ok': 'finish',
};
/** Contract section 7 focus anchors; the passengers row uses the customer card's anchor while its details need a fix. */
const ANCHORS: Record<string, string[]> = {
  passengers: ['bf-focus-contact', 'bf-focus-passenger-name'], 'id-proofs': ['bf-focus-id-proof'], services: ['bf-focus-add-service'],
  'package-price': ['bf-focus-package-price'], 'separate-prices': ['bf-focus-separate-prices'], 'bill-to': ['bf-focus-bill-to'],
  'payment-plan': ['bf-focus-payment-plan'], 'customer-ok': ['bf-focus-customer-ok'],
};
const FALLBACK: Record<string, string> = {
  passengers: 'passengers-heading', 'id-proofs': 'passengers-heading', services: 'bf-services-label', 'package-price': 'price-heading',
  'separate-prices': 'price-heading', 'bill-to': 'billTo-heading', 'payment-plan': 'plan-heading', 'customer-ok': 'ok-heading',
};
const STEP_NO = { travellers: 1, stay: 2, finish: 3 } as const;

const ready = (page: Page) => page.locator('#bf-ready');

interface RowFacts {
  key: string;
  label: string;
  done: boolean;
}

async function rowsOf(page: Page): Promise<RowFacts[]> {
  return ready(page)
    .locator('[data-ready-key]')
    .evaluateAll((els) =>
      els.map((e) => ({
        key: e.getAttribute('data-ready-key') ?? '',
        done: e.getAttribute('data-done') === 'true',
        // The visible name: the first block of text (done rows: the muted name; to-do rows: the bold name).
        label: (e.tagName === 'LI' ? e.querySelector('span.flex-1')?.firstChild?.textContent : e.querySelector('span.font-semibold')?.textContent)?.trim() ?? '',
      })),
    );
}

/**
 * The rows once the screen has settled. Before the passengers card reports its rows (an effect after hydration) the
 * list counts the Deal's traveller rows; after it, only named passengers (vn-gaps: "Name 1 passenger"). CI run
 * 47201633246 read the first state and then found the row changed, so read only after hydration and two equal reads.
 */
async function settledRows(page: Page): Promise<RowFacts[]> {
  await waitForHydration(page);
  let previous = '';
  let rows: RowFacts[] = [];
  await expect
    .poll(
      async () => {
        rows = await rowsOf(page);
        const now = JSON.stringify(rows);
        const same = now === previous;
        previous = now;
        return same;
      },
      { intervals: [250], timeout: 10_000 },
    )
    .toBe(true);
  return rows;
}

function leftLine(rows: RowFacts[]): string {
  const todo = rows.filter((r) => !r.done).map((r) => r.label);
  if (todo.length === 0) return 'All checks are done.';
  if (todo.length > 3) return `${todo.length} things left. Start with ${todo[0]}.`;
  const list = todo.length < 2 ? todo.join('') : `${todo.slice(0, -1).join(', ')} and ${todo[todo.length - 1]}`;
  return `Left to do: ${list}.`;
}

/** The element ids a row may land on: each anchor's target that exists, else the card's heading. */
async function targetsOf(page: Page, key: string): Promise<string[]> {
  return page.evaluate(
    ({ anchors, fallback }) => {
      const found = anchors
        .map((id) => document.getElementById(id)?.dataset.focusTarget ?? null)
        .filter((t): t is string => Boolean(t && document.getElementById(t)));
      return found.length > 0 ? found : [fallback];
    },
    { anchors: ANCHORS[key]!, fallback: FALLBACK[key]! },
  );
}

test.describe('"Before you submit": every checklist state of the gallery', () => {
  for (const scenario of SCENARIOS) {
    test(`rows, count, bar, plain line and heading agree: ${scenario}`, async ({ page }) => {
      await open(page, `bookform-${scenario}--finish`);
      const rows = await settledRows(page);
      expect(rows.length, scenario).toBeGreaterThanOrEqual(7);
      expect(rows.length, scenario).toBeLessThanOrEqual(8);
      expect(rows.slice(0, 4).map((r) => r.key), scenario).toEqual(['passengers', 'id-proofs', 'services', 'package-price']);
      expect(rows.slice(-3).map((r) => r.key), scenario).toEqual(['bill-to', 'payment-plan', 'customer-ok']);
      const done = rows.filter((r) => r.done).length;
      await expect(ready(page), scenario).toContainText(`${done} of ${rows.length} done`);
      const bar = ready(page).getByRole('progressbar');
      await expect(bar).toHaveAttribute('aria-valuenow', String(done));
      await expect(bar).toHaveAttribute('aria-valuemax', String(rows.length));
      await expect(bar).toHaveAttribute('aria-valuetext', `${done} of ${rows.length} checks done`);
      await expect(page.locator('#bf-ready-left')).toHaveText(leftLine(rows));
      await expect(ready(page).getByRole('heading', { level: 3 })).toHaveText(done === rows.length ? 'Ready to submit' : 'Before you submit');
      // Done rows are not buttons and say so in words; every row still to do is a button with a reason and an action.
      await expect(ready(page).locator('li[data-done="true"]')).toHaveCount(done);
      await expect(ready(page).locator('li[data-done="true"] button')).toHaveCount(0);
      for (const r of rows.filter((x) => x.done)) await expect(ready(page).locator(`li[data-ready-key="${r.key}"]`)).toContainText(': done');
      const buttons = ready(page).locator('button[data-ready-key]');
      await expect(buttons).toHaveCount(rows.length - done);
      for (const r of rows.filter((x) => !x.done)) {
        const button = ready(page).locator(`button[data-ready-key="${r.key}"]`);
        await expect(button).toHaveAccessibleName(new RegExp(`^${r.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*: not done\\.\\s*\\S`));
        await expect(button).toContainText(STEP_OF[r.key] === 'finish' ? 'Fix' : `Go to step ${STEP_NO[STEP_OF[r.key]!]}`);
      }
      // The hint under Submit counts the same rows and links back to the list.
      const left = rows.length - done;
      if (left > 0) {
        await expect(page.locator('#bf-submit-reason')).toContainText(`${left} ${left === 1 ? 'item' : 'items'} left in “Before you submit”`);
      }
    });
  }

  for (const scenario of SCENARIOS) {
    test(`each row still to do opens its step with the cursor on its field: ${scenario}`, async ({ page }) => {
      test.setTimeout(180_000);
      await open(page, `bookform-${scenario}--finish`);
      const keys = (await settledRows(page)).filter((r) => !r.done).map((r) => r.key);
      for (const key of keys) {
        await open(page, `bookform-${scenario}--finish`);
        await settledRows(page);
        const targets = await targetsOf(page, key);
        await ready(page).locator(`button[data-ready-key="${key}"]`).click();
        await expect(page, `${scenario}: ${key}`).toHaveURL(new RegExp(`bookform-${scenario}--${STEP_OF[key]}$`));
        await expect
          .poll(() => page.evaluate(() => document.activeElement?.id ?? ''), { message: `${scenario}: ${key} focus (expected one of ${targets.join(', ')})`, timeout: 10_000 })
          .toMatch(new RegExp(`^(${targets.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`));
      }
    });
  }

  test('keyboard: Enter on a row works like a click; the hint under Submit focuses the list heading', async ({ page }) => {
    await open(page, 'bookform-v2-empty--finish');
    const first = ready(page).locator('button[data-ready-key]').first();
    const key = (await first.getAttribute('data-ready-key'))!;
    await first.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`bookform-v2-empty--${STEP_OF[key]}$`));
    await open(page, 'bookform-v2-empty--finish');
    await page.locator('#bf-submit-reason').getByRole('button', { name: '“Before you submit”' }).click();
    await expect(page.locator('#bf-ready-heading')).toBeFocused();
  });

  test('no sideways scroll at 375 px with the list open', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    for (const scenario of ['v2-empty', 'gaps', 'owner'] as const) {
      await open(page, `bookform-${scenario}--finish`);
      await noHorizontalScroll(page, `bookform-${scenario}--finish`);
    }
  });
});

test.describe('Step bar marks (fixes-booknow.md "Step bar")', () => {
  const MARK_WORDS = { complete: '(complete)', 'flight-times': '(flight details to add)', unfinished: '(not finished)' } as const;

  for (const scenario of SCENARIOS) {
    test(`marks follow the list and are said in words: ${scenario}`, async ({ page }) => {
      await open(page, `bookform-${scenario}--finish`);
      const rows = await settledRows(page);
      const isDone = (key: string) => rows.find((r) => r.key === key)?.done === true;
      const steps = page.locator('main').getByRole('navigation', { name: 'Booking steps' }).getByRole('button');
      await expect(steps).toHaveCount(3);
      const marks = await steps.evaluateAll((els) => els.map((e) => e.getAttribute('data-step-mark') ?? ''));
      expect(marks[0], `${scenario}: step 1`).toBe(isDone('passengers') ? 'complete' : 'unfinished');
      expect(marks[1], `${scenario}: step 2`).toMatch(isDone('services') ? /^(complete|flight-times)$/ : /^unfinished$/);
      expect(marks[2], `${scenario}: step 3`).toBe(rows.every((r) => r.done) ? 'complete' : 'unfinished');
      for (const [i, mark] of marks.entries()) {
        const button = steps.nth(i);
        await expect(button).toHaveAccessibleName(new RegExp(`^Step ${i + 1}: .+ ${MARK_WORDS[mark as keyof typeof MARK_WORDS].replace(/[()]/g, '\\$&')}$`));
        // A green check or an amber mark only for a finished step or flight details to add; nothing while unfinished.
        await expect(button.locator('svg')).toHaveCount(mark === 'unfinished' ? 0 : 1);
      }
    });
  }

  test('a new empty draft shows no marks at all before anything is typed', async ({ page }) => {
    await open(page, 'bookform-v2-empty--travellers');
    const steps = page.locator('main').getByRole('navigation', { name: 'Booking steps' }).getByRole('button');
    await expect(steps.locator('svg')).toHaveCount(0);
    for (let i = 0; i < 3; i += 1) await expect(steps.nth(i)).toHaveAttribute('data-step-mark', 'unfinished');
  });
});
