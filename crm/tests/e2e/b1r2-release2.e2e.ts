import { mkdirSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { BOOK_RELIABILITY_TEXT, ID_PROOF_TEXT } from '../../src/modules/fulfilment/contracts';
import { VISA_TEXT } from '../../src/modules/visa/contracts';
import { pageReady } from '../helpers/page-ready';

/**
 * Batch 1 release 2 (contract-release2.md 5 and 7.6) through the
 * design-preview gallery: the Passengers card while a change or a fix is open,
 * and a refused row on the Visa page. Layout at 1280 and 375 px and at 200 %
 * zoom, keyboard, focus and axe. Synthetic props, no Supabase: what the
 * database keeps, refuses and settles is proved and pictured by the journey
 * tests/e2e/b1r2-release2.real.e2e.ts, never here.
 */

test.use({ reducedMotion: 'reduce' });

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const SHOTS = 'test-results/b1r2-gallery';
mkdirSync(SHOTS, { recursive: true });

const A = 'Sample Traveller A';
const B = 'Sample Traveller B';
const NEW_NAME = 'Sample Traveller E';
const T = BOOK_RELIABILITY_TEXT;
const KINDS = [
  { kind: 'change', state: 'b1r2-passengers-change', rename: T.renameInChange, remove: T.removeInChange },
  { kind: 'fix', state: 'b1r2-passengers-fix', rename: T.renameInFix, remove: T.removeInFix },
] as const;
const VISA_STATE = 'b1r2-visa-name-change';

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

const textSize = (page: Page, size: string) => page.evaluate((s) => void (document.documentElement.style.fontSize = s), size);
const settled = (page: Page) => page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));

const focusVisible = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return false;
    const s = getComputedStyle(el);
    return (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || (s.boxShadow !== 'none' && s.boxShadow !== '');
  });

/** The same moment at 1280 px, 375 px and 200 % zoom (a 1280 px window is then 640 px wide): no sideways scroll, axe clean, one picture each. */
async function look(page: Page, name: string, at: Locator) {
  for (const [label, width] of [['1280', 1280], ['375', 375], ['zoom200', 640]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await settled(page);
    await at.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await noSidewaysScroll(page, `${name} at ${label}`);
    expect(await axe(page), `${name} at ${label}`).toEqual([]);
    await page.screenshot({ path: `${SHOTS}/${name}-${label}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

/** A dialog fits the window, also with doubled text: every button can be reached inside it. */
async function dialogFits(page: Page, dialog: Locator, buttons: string[]) {
  for (const [width, size] of [[375, ''], [640, '200%']] as const) {
    await page.setViewportSize({ width, height: 900 });
    await textSize(page, size);
    for (const name of buttons) {
      const button = dialog.getByRole('button', { name, exact: true }).last();
      await button.scrollIntoViewIfNeeded();
      const box = (await button.boundingBox())!;
      expect(box.x, `${name} at ${width}`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${name} at ${width}`).toBeLessThanOrEqual(width);
      expect(box.y + box.height, `${name} at ${width}`).toBeLessThanOrEqual(900);
    }
  }
  await textSize(page, '');
  await page.setViewportSize({ width: 1280, height: 900 });
}

/** The notice lies inside the visible part of the table, sideways, and nothing in it is cut off. */
async function noticeInView(table: Locator, notice: Locator, label: string) {
  const outer = (await table.boundingBox())!;
  const box = (await notice.boundingBox())!;
  expect(box.x, `left edge, ${label}`).toBeGreaterThanOrEqual(outer.x);
  expect(box.x + box.width, `right edge, ${label}`).toBeLessThanOrEqual(outer.x + outer.width);
  expect(await notice.evaluate((el) => el.scrollWidth - el.clientWidth), `words cut off, ${label}`).toBeLessThanOrEqual(0);
}

const inDialog = (page: Page) => page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"], [role="alertdialog"]')));
const card = (page: Page) => page.locator('main');
const nameBox = (page: Page, n: number) => card(page).getByLabel(`Passenger ${n} full name`);
const row = (page: Page, n: number) => card(page).getByRole('list', { name: 'Passengers' }).getByRole('listitem').nth(n - 1);
const adults = (page: Page) => card(page).getByRole('spinbutton', { name: 'Adults' });
const renameDialog = (page: Page) => page.getByRole('dialog', { name: T.renameRevisingTitle });
const removeDialog = (page: Page) => page.getByRole('dialog', { name: `Remove ${B} from this booking?` });

async function askRename(page: Page) {
  await nameBox(page, 2).fill(NEW_NAME);
  await nameBox(page, 2).blur();
  await expect(renameDialog(page)).toBeVisible({ timeout: 20_000 });
}

async function askRemove(page: Page) {
  await adults(page).fill('1');
  await adults(page).blur();
  await card(page).getByRole('button', { name: `Remove ${B}` }).click();
  await expect(removeDialog(page)).toBeVisible();
}

for (const state of [...KINDS.map((k) => k.state), VISA_STATE]) {
  test(`${state}: axe clean, one h1, no sideways scroll at 1280 and 375 px and at 200 % zoom`, async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, state);
    expect(await page.getByRole('heading', { level: 1 }).count(), state).toBe(1);
    await look(page, state, state === VISA_STATE ? page.getByRole('heading', { level: 1 }) : page.locator('#passengers-heading'));
  });
}

test('doubled text on a 640 px window: a change and a fix make the form no wider than a first draft', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 640, height: 900 });
  const widths: number[] = [];
  for (const state of ['bookform-owner--travellers', ...KINDS.map((k) => k.state)]) {
    await open(page, state);
    await textSize(page, '200%');
    widths.push(await page.evaluate(() => document.documentElement.scrollWidth));
  }
  expect(Math.max(...widths.slice(1)), `widths ${widths.join(', ')}`).toBeLessThanOrEqual(widths[0]!);
});

for (const { kind, state, rename, remove } of KINDS) {
  test(`${kind}, a new name: the question says when the files are replaced, and "Keep the old name" keeps it`, async ({ page }) => {
    test.setTimeout(180_000);
    await open(page, state);
    await askRename(page);
    const dialog = renameDialog(page);
    await expect(dialog).toContainText(rename);
    await expect(dialog).toContainText(`${B} → ${NEW_NAME}`);
    await expect(page.getByText(T.renameRemovesIdProofs)).toHaveCount(0);
    expect(await inDialog(page), 'focus is in the dialog').toBe(true);
    await look(page, `${kind}-rename-question`, dialog);
    await dialogFits(page, dialog, [T.renameKeep, T.renameConfirm]);

    // Keyboard: Tab stays inside, each stop shows its focus, Escape is "Keep the old name".
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press('Tab');
      expect(await inDialog(page), `Tab ${i + 1} stays in the dialog`).toBe(true);
      expect(await focusVisible(page), `Tab ${i + 1} shows focus`).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(nameBox(page, 2)).toHaveValue(B);
    await expect(row(page, 2)).toContainText('ID proof attached');

    await askRename(page);
    await renameDialog(page).getByRole('button', { name: T.renameKeep, exact: true }).last().click();
    await expect(nameBox(page, 2)).toHaveValue(B);
    await expect(row(page, 2)).toContainText('ID proof attached');
  });

  test(`${kind}, a new name confirmed: the note names the person, and the row asks for the new ID`, async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, state);
    await askRename(page);
    await renameDialog(page).getByRole('button', { name: T.renameConfirm }).click();
    const note = card(page).getByRole('status').filter({ hasText: ID_PROOF_TEXT.replacedWhenApproved.replace('{name}', NEW_NAME) });
    await expect(note).toBeVisible({ timeout: 20_000 });
    await expect(nameBox(page, 2)).toHaveValue(NEW_NAME);
    await expect(row(page, 2)).toContainText('ID proof needed');
    await expect(row(page, 1)).toContainText('ID proof attached (2 files)');
    await expect(page.getByText('ID proof removed because the name changed', { exact: false })).toHaveCount(0);
    await look(page, `${kind}-rename-note`, note);
  });

  test(`${kind}, a removal: the question says how to undo it, and the card shows who is left`, async ({ page }) => {
    test.setTimeout(180_000);
    await open(page, state);
    await askRemove(page);
    const dialog = removeDialog(page);
    await expect(dialog).toContainText(remove);
    await expect(dialog).not.toContainText('Their ID proof files go with them.');
    expect(await inDialog(page), 'focus is in the dialog').toBe(true);
    await look(page, `${kind}-remove-question`, dialog);
    await dialogFits(page, dialog, ['Keep passenger', 'Remove passenger']);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(nameBox(page, 2)).toHaveValue(B);

    await card(page).getByRole('button', { name: `Remove ${B}` }).click();
    await removeDialog(page).getByRole('button', { name: 'Remove passenger' }).click();
    await expect(card(page).getByRole('button', { name: `Attach ID proof for ${B}` })).toHaveCount(0);
    await expect(nameBox(page, 1)).toHaveValue(A);
    await look(page, `${kind}-remove-after`, page.locator('#passengers-heading'));
  });

  test(`${kind}, "Remove" on an ID file: the accepted file stays with the reason beside it, the file attached now goes`, async ({ page }) => {
    test.setTimeout(120_000);
    page.on('dialog', (d) => void d.accept());
    await open(page, state);
    await card(page).getByRole('button', { name: `Attach ID proof for ${A}` }).click();
    const dialog = page.getByRole('dialog', { name: `ID proof · ${A}` });
    const files = dialog.getByRole('list', { name: `ID proof files of ${A}` });
    await expect(files.getByRole('listitem')).toHaveCount(2);
    await files.getByRole('button', { name: 'Remove sample-id-front-1.jpg' }).click();
    const refusal = files.getByRole('listitem').filter({ hasText: 'sample-id-front-1.jpg' }).getByRole('alert');
    await expect(refusal).toHaveText(ID_PROOF_TEXT.acceptedFileKept);
    await expect(files.getByRole('listitem')).toHaveCount(2);
    await look(page, `${kind}-id-file-kept`, refusal);
    await files.getByRole('button', { name: 'Remove sample-new-id.pdf' }).click();
    await expect(files.getByRole('listitem')).toHaveCount(1);
    await expect(files).toContainText('sample-id-front-1.jpg');
  });
}

test('change, a passenger added: no question is asked, and the new row asks for its ID', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page, 'b1r2-passengers-change');
  await adults(page).fill('3');
  await adults(page).blur();
  await expect(nameBox(page, 3)).toHaveValue('');
  await nameBox(page, 3).fill('Sample Traveller F');
  await nameBox(page, 3).blur();
  await expect(card(page).getByRole('button', { name: 'Attach ID proof for Sample Traveller F' })).toBeVisible();
  await expect(row(page, 3)).toContainText('ID proof needed');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await look(page, 'change-passenger-added', nameBox(page, 3));
});

test('a first draft keeps its own words for a removal', async ({ page }) => {
  await open(page, 'bookform-owner--travellers');
  await askRemove(page);
  await expect(removeDialog(page)).toContainText('The passenger is removed from this booking draft. Their ID proof files go with them.');
  await expect(removeDialog(page)).not.toContainText('accepted booking');
});

test('Visa row: the refusal names the reason and the typed passport number stays', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page, VISA_STATE);
  const field = card(page).getByLabel(/^Passport number for /);
  await field.fill('SAMPLE0001');
  await card(page).getByRole('row').filter({ has: page.getByLabel(/^Passport number for /) }).getByRole('button', { name: /^Save/ }).click();
  const refusal = card(page).getByRole('alert').filter({ hasText: VISA_TEXT.passengerNameChange });
  await expect(refusal).toBeVisible();
  await expect(field).toHaveValue('SAMPLE0001');
  await look(page, 'visa-name-change-refused', refusal);
  // The table is wider than a small screen and scrolls: the whole notice stays in the visible part at both ends.
  const table = page.getByRole('region', { name: /^Passengers and documents table/ });
  for (const [label, width] of [['1280', 1280], ['375', 375], ['zoom200', 640]] as const) {
    await page.setViewportSize({ width, height: 900 });
    for (const end of ['left', 'right'] as const) {
      const scrolled = await table.evaluate((el, to) => {
        el.scrollLeft = to === 'left' ? 0 : el.scrollWidth;
        return el.scrollLeft;
      }, end);
      expect(scrolled > 0, `the table scrolls to the ${end} at ${label}`).toBe(end === 'right' && width < 1280);
      await noticeInView(table, refusal, `${end} at ${label}`);
      await refusal.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
      await page.screenshot({ path: `${SHOTS}/visa-name-change-refused-${label}-${end}.png` });
    }
  }
  await expect(field).toHaveValue('SAMPLE0001');
});
