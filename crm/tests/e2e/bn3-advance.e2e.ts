import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, axe, cspSuite, open } from './b11-helpers';

/**
 * Batch 4 (BN3) item 12 through the design-preview gallery
 * (src/app/preview/[state]/bn3-advance-states.tsx): right after the first
 * payment plan is saved, one question about the advance; "Yes, tell Accounts"
 * opens the report form with instalment 1's amount; the report takes an
 * optional proof file; a reported payment shows its proofs with Remove and
 * Attach proof; the Accounts check card shows "Proof from Sales". Synthetic
 * view models and stand-in actions that read and write nothing: interaction
 * evidence only. Saving against a database is the journey suite
 * (bn3-book-now.real.e2e.ts).
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = ['bn3-advance-plan', 'bn3-advance-proof-failed', 'bn3-advance-proof-row', 'bn3-advance-proof-handled', 'bn3-advance-accounts-proof', 'bn3-advance-accounts-none'];

accessibilitySuite('BN3 advance and proof: accessibility', STATES);
cspSuite('BN3 advance and proof: production style policy', STATES);

const main = (page: Page) => page.locator('main');
const plan = (page: Page) => main(page).locator('section#plan');
const dialog = (page: Page) => page.getByRole('dialog');
const ADVANCE = 'Has this advance been received?';
const SINGLE = 'Has this payment been received?';
const PREFILLED = 'Amount filled in from instalment 1. Check it against what the customer actually paid.';
const pdf = (name = 'synthetic-proof.pdf') => ({ name, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 synthetic payment proof') });

async function settled(page: Page) {
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
}

/** Two instalments that match the ₹40,000 total; the card saves itself once both rows are complete. */
async function typeTwoInstalments(page: Page) {
  const p = plan(page);
  await p.getByRole('button', { name: 'Add instalment' }).click();
  await p.getByRole('button', { name: 'Add instalment' }).click();
  await p.locator('#payment-1-amount').fill('10000');
  await p.locator('#payment-1-due').fill('2026-10-12');
  await p.locator('#payment-2-amount').fill('30000');
  await p.locator('#payment-2-due').fill('2026-10-20');
}

/** The question waits while focus is in the instalment rows (review); moving focus to the plan heading lets it open. */
async function leaveRows(page: Page) {
  await page.locator('#plan-heading').focus();
}

test.describe('The advance question after the first plan save', () => {
  test('two instalments: "Has this advance been received?" with instalment 1, focus on "Not yet"', async ({ page }) => {
    await open(page, 'bn3-advance-plan');
    await typeTwoInstalments(page);
    await expect(page.locator('#pill-plan')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
    // Saved while focus is still in the rows: nothing opens yet.
    await page.waitForTimeout(500);
    await expect(dialog(page)).toHaveCount(0);
    await leaveRows(page);
    const d = dialog(page);
    await expect(d.getByRole('heading', { name: ADVANCE })).toBeVisible();
    await expect(d).toContainText('Advance: ₹10,000, due');
    await expect(d).toContainText('It counts as paid only after Accounts checks it.');
    await settled(page);
    await expect(d.getByRole('button', { name: 'Not yet' })).toBeFocused();
    expect(await axe(page)).toEqual([]);
  });

  test('one instalment: "Has this payment been received?"', async ({ page }) => {
    await open(page, 'bn3-advance-plan');
    const p = plan(page);
    await p.getByRole('button', { name: 'Pay in full (one instalment)' }).click();
    await p.locator('#payment-1-due').fill('2026-10-12');
    await leaveRows(page);
    await expect(dialog(page).getByRole('heading', { name: SINGLE })).toBeVisible({ timeout: 15_000 });
  });

  test('"Not yet" closes it, focus returns to the plan heading, nothing changes and it does not reappear', async ({ page }) => {
    await open(page, 'bn3-advance-plan');
    await typeTwoInstalments(page);
    await leaveRows(page);
    await expect(dialog(page).getByRole('heading', { name: ADVANCE })).toBeVisible({ timeout: 15_000 });
    await settled(page);
    await dialog(page).getByRole('button', { name: 'Not yet' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator('#plan-heading')).toBeFocused();
    await expect(main(page).locator('details#sec-claim')).not.toHaveAttribute('open', /.*/);
    await expect(plan(page).locator('#payment-1-amount')).toHaveValue('10000');
    // Another save of the plan in the same visit does not ask again.
    await plan(page).locator('#payment-2-amount').fill('30001');
    await plan(page).locator('#payment-2-amount').fill('30000');
    await expect(page.locator('#pill-plan')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
    await page.waitForTimeout(1500);
    await expect(dialog(page)).toHaveCount(0);
  });

  test('Escape counts as "Not yet"', async ({ page }) => {
    await open(page, 'bn3-advance-plan');
    await typeTwoInstalments(page);
    await leaveRows(page);
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
    await settled(page);
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator('#plan-heading')).toBeFocused();
  });

  test('"Yes, tell Accounts" opens the report form with the amount and focus on "How they paid" (keyboard only)', async ({ page }) => {
    await open(page, 'bn3-advance-plan');
    await typeTwoInstalments(page);
    await leaveRows(page);
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
    await settled(page);
    // Keyboard path: focus starts on "Not yet"; Tab reaches "Yes, tell Accounts".
    await page.keyboard.press('Tab');
    await expect(dialog(page).getByRole('button', { name: 'Yes, tell Accounts' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toHaveCount(0);
    const card = main(page).locator('details#sec-claim');
    await expect(card).toHaveAttribute('open', '');
    await expect(card.getByRole('status').filter({ hasText: PREFILLED })).toBeVisible();
    await expect(card.locator('#bk-claim-amount')).toHaveValue('10000');
    await expect(card.locator('#bk-claim-mode')).toBeFocused();
    // The plan is unchanged.
    await expect(plan(page).locator('#payment-1-amount')).toHaveValue('10000');
  });
});

test.describe('Report a payment with a proof file', () => {
  test('the file box is optional, named and described; a wrong file is refused before sending', async ({ page }) => {
    await open(page, 'bn3-advance-plan');
    await main(page).locator('details#sec-claim > summary').click();
    const file = main(page).getByLabel('Proof of payment (optional)');
    await expect(file).toHaveAttribute('type', 'file');
    await expect(file).toHaveAttribute('accept', 'application/pdf,image/jpeg,image/png,image/webp');
    await expect(main(page)).toContainText('Only Sales on this deal, the branch Manager and Accounts can open it.');
    await file.setInputFiles({ name: 'synthetic-note.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic') });
    await expect(main(page)).toContainText('Use a PDF, JPG, PNG or WebP file up to 4 MB. Nothing was uploaded.');
    await expect(file).toHaveAttribute('aria-invalid', 'true');
  });

  test('"Send to Accounts" with a file answers "with the proof"', async ({ page }) => {
    await open(page, 'bn3-advance-plan');
    await main(page).locator('details#sec-claim > summary').click();
    const card = main(page).locator('details#sec-claim');
    await card.getByLabel('How they paid').selectOption('cash');
    await card.getByLabel('Amount ₹').fill('10000');
    await card.getByLabel('Paid by').fill('Sample Customer A');
    await card.getByLabel('Proof of payment (optional)').setInputFiles(pdf());
    await card.getByRole('button', { name: 'Send to Accounts' }).click();
    await expect(card).toContainText('Sent to Accounts with the proof. It is not money until Accounts checks it.', { timeout: 15_000 });
  });

  test('the "proof failed" answer keeps the report and says to attach it again', async ({ page }) => {
    await open(page, 'bn3-advance-proof-failed');
    await main(page).locator('details#sec-claim > summary').click();
    const card = main(page).locator('details#sec-claim');
    await card.getByLabel('Proof of payment (optional)').setInputFiles(pdf());
    await card.getByRole('button', { name: 'Send to Accounts' }).click();
    await expect(card).toContainText('Sent to Accounts. The proof file did not upload. Attach it again on the payment below.', { timeout: 15_000 });
  });
});

test.describe('Proofs on a reported payment', () => {
  test('a stored proof is a link with Remove; an unfinished one says so; Attach proof uploads on choose', async ({ page }) => {
    await open(page, 'bn3-advance-proof-row');
    await main(page).locator('details#sec-claim > summary').click();
    const files = main(page).getByRole('list', { name: 'Proof files' });
    const link = files.getByRole('link', { name: 'sample-upi-screenshot.png' });
    await expect(link).toHaveAttribute('href', /^\/app\/bookings\/claim-proof\/[0-9a-f-]{36}$/);
    await expect(files.getByRole('listitem').first()).toContainText('Proof: sample-upi-screenshot.png');
    await expect(files).toContainText('sample-bank-slip.pdf: upload did not finish, not stored');
    await expect(files.getByRole('button', { name: 'Remove sample-upi-screenshot.png' })).toBeVisible();
    await files.getByRole('button', { name: 'Remove sample-upi-screenshot.png' }).click();
    await expect(main(page).getByRole('alert')).toHaveCount(0);
    const attach = main(page).getByLabel('Attach proof');
    await expect(attach).toHaveAttribute('type', 'file');
    // While Remove is on its way the file box is disabled and a chosen file is ignored (one action at a time);
    // the next choice is made once the remove has answered, as a person would.
    await expect(attach).toBeEnabled({ timeout: 15_000 });
    await attach.setInputFiles({ name: 'synthetic-big.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(4 * 1024 * 1024 + 1, 37) });
    await expect(main(page).getByRole('alert')).toContainText('Use a PDF, JPG, PNG or WebP file up to 4 MB. Nothing was uploaded.');
    await attach.setInputFiles(pdf('synthetic-second.pdf'));
    await expect(main(page).getByRole('alert')).toHaveCount(0);
  });

  test('a payment Accounts already handled: the proof is a link only', async ({ page }) => {
    await open(page, 'bn3-advance-proof-handled');
    await main(page).locator('details#sec-claim > summary').click();
    const files = main(page).getByRole('list', { name: 'Proof files' });
    await expect(files.getByRole('link', { name: 'sample-upi-screenshot.png' })).toBeVisible();
    await expect(files.getByRole('button', { name: /Remove/ })).toHaveCount(0);
    await expect(main(page).getByLabel('Attach proof')).toHaveCount(0);
  });
});

test.describe('Accounts check card', () => {
  test('"Proof from Sales" lists each file as a link with who attached it', async ({ page }) => {
    await open(page, 'bn3-advance-accounts-proof');
    const card = main(page).getByRole('article').first();
    await expect(card).toContainText('Proof from Sales');
    await expect(card.getByRole('link', { name: 'sample-upi-screenshot.png' })).toHaveAttribute('href', /^\/app\/bookings\/claim-proof\//);
    await expect(card.getByRole('link', { name: 'sample-bank-statement-line.pdf' })).toBeVisible();
    await expect(card).toContainText('attached by Synthetic Sales Delhi A');
  });

  test('without a proof: "None attached"', async ({ page }) => {
    await open(page, 'bn3-advance-accounts-none');
    const card = main(page).getByRole('article').first();
    await expect(card).toContainText('Proof from Sales');
    await expect(card).toContainText('None attached');
    await expect(card.getByRole('link')).toHaveCount(0);
  });
});
