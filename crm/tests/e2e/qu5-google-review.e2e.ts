import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, open } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Issues batch 5, item 22 (QU5, contract-batch5-queues.md 4.7 and 5.6),
 * gallery part: the "Google review" row of the Deal Overview from the
 * qu5-google-review-* preview states (src/app/preview/[state]/qu5-review-states.tsx,
 * synthetic props and stand-in actions that run the real form parser).
 *
 *   - Three row states: not received with "Mark as received", not received
 *     read only, received (date, who, the link in a new tab, "Undo").
 *   - The mark dialog: labels, hint, default date, refusals with the field
 *     highlighted and the typed values kept, focus back to the opener.
 *   - The undo confirmation: "Keep it" and "Undo the mark", a refusal.
 *   - axe at 1440 and 390, one h1, no sideways scroll at 390 and 200 % zoom.
 *
 * The database side is tests/db/qu5-google-review.test.ts.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = [
  'qu5-google-review-not-received',
  'qu5-google-review-read-only',
  'qu5-google-review-received',
  'qu5-google-review-received-no-link',
  'qu5-google-review-dialog',
  'qu5-google-review-dialog-taken',
  'qu5-google-review-undo',
  'qu5-google-review-undo-changed',
];

async function openReady(page: Page, state: string) {
  await open(page, state);
  await waitForHydration(page);
}

const row = (page: Page) => page.locator('[data-slot="overview-google-review"]');

accessibilitySuite('QU5 Google review: accessibility', STATES);

test.describe('QU5 Google review: row states', () => {
  test('not received, may mark: the words and "Mark as received"', async ({ page }) => {
    await openReady(page, 'qu5-google-review-not-received');
    await expect(row(page)).toContainText('Not received yet');
    await expect(row(page).getByRole('button', { name: 'Mark as received' })).toBeVisible();
  });

  test('not received, may not mark: the words only', async ({ page }) => {
    await openReady(page, 'qu5-google-review-read-only');
    await expect(row(page)).toContainText('Not received yet');
    await expect(row(page).getByRole('button')).toHaveCount(0);
  });

  test('received: date, who marked it, the link opens in a new tab with noopener, and Undo', async ({ page }) => {
    await openReady(page, 'qu5-google-review-received');
    await expect(row(page)).toContainText('Received on 12 Dec 2026');
    await expect(row(page)).toContainText('Marked by Synthetic Sales Delhi A');
    const link = row(page).getByRole('link', { name: /Open the review/ });
    await expect(link).toHaveAttribute('href', 'https://example.com/synthetic-review/22');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(link).toHaveAccessibleName(/Open the review\s+\(opens in a new tab\)/);
    // The link is never shown as text.
    await expect(row(page)).not.toContainText('example.com');
    await expect(row(page).getByRole('button', { name: 'Undo' })).toBeVisible();
  });

  test('received with no link and no right to mark: no link, no button', async ({ page }) => {
    await openReady(page, 'qu5-google-review-received-no-link');
    await expect(row(page)).toContainText('Received on 12 Dec 2026');
    await expect(row(page).getByRole('link')).toHaveCount(0);
    await expect(row(page).getByRole('button')).toHaveCount(0);
  });
});

test.describe('QU5 Google review: mark dialog', () => {
  test('labels, hint, today as the default and the latest date; Cancel returns focus to the opener', async ({ page }) => {
    await openReady(page, 'qu5-google-review-not-received');
    const opener = row(page).getByRole('button', { name: 'Mark as received' });
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Mark the Google review as received' });
    await expect(dialog).toBeVisible();
    const date = dialog.getByLabel('Date the review was seen');
    const max = await date.getAttribute('max');
    await expect(date).toHaveValue(max!);
    const link = dialog.getByLabel(/Link to the review/);
    await expect(link).toHaveAttribute('type', 'url');
    await expect(link).toHaveAttribute('inputmode', 'url');
    await expect(link).toHaveAttribute('maxlength', '500');
    await expect(dialog).toContainText('Starts with https://');
    await expect(dialog).toContainText('(optional)');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  test('a link that is not https is refused with the field highlighted and the typed values kept; a good link saves', async ({ page }) => {
    await openReady(page, 'qu5-google-review-not-received');
    await row(page).getByRole('button', { name: 'Mark as received' }).click();
    const dialog = page.getByRole('dialog', { name: 'Mark the Google review as received' });
    const link = dialog.getByLabel(/Link to the review/);
    await link.fill('http://example.com/synthetic');
    await dialog.getByRole('button', { name: 'Mark as received' }).click();
    await expect(dialog.getByRole('alert').filter({ hasText: 'Check the highlighted field and try again.' })).toBeVisible();
    await expect(dialog).toContainText('Enter a link that starts with https://, or leave it empty.');
    await expect(link).toHaveAttribute('aria-invalid', 'true');
    await expect(link).toHaveValue('http://example.com/synthetic');
    await link.fill('https://example.com/synthetic');
    await dialog.getByRole('button', { name: 'Mark as received' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row(page).getByRole('status')).toHaveText('Google review marked as received.');
  });

  test('someone marked it first: the refusal shows and the typed values stay', async ({ page }) => {
    await openReady(page, 'qu5-google-review-dialog-taken');
    const dialog = page.getByRole('dialog', { name: 'Mark the Google review as received' });
    const link = dialog.getByLabel(/Link to the review/);
    await link.fill('https://example.com/synthetic-kept');
    await dialog.getByRole('button', { name: 'Mark as received' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Someone already marked this review as received. Reload the page.');
    await expect(link).toHaveValue('https://example.com/synthetic-kept');
  });
});

test.describe('QU5 Google review: undo', () => {
  test('the confirmation says what happens; Keep it closes; Undo the mark removes it', async ({ page }) => {
    await openReady(page, 'qu5-google-review-received');
    const opener = row(page).getByRole('button', { name: 'Undo' });
    await opener.click();
    const confirm = page.getByRole('alertdialog', { name: 'Undo the Google review mark?' });
    await expect(confirm).toContainText('The Deal goes back to "Not received yet". The date and link are cleared.');
    await expect(confirm.getByRole('button', { name: 'Keep it' })).toBeFocused();
    await confirm.getByRole('button', { name: 'Keep it' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(opener).toBeFocused();
    await opener.click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Undo the mark' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(row(page).getByRole('status')).toHaveText('Google review mark removed.');
  });

  test('a refusal stays in the confirmation', async ({ page }) => {
    await openReady(page, 'qu5-google-review-undo-changed');
    const confirm = page.getByRole('alertdialog', { name: 'Undo the Google review mark?' });
    await confirm.getByRole('button', { name: 'Undo the mark' }).click();
    await expect(confirm.getByRole('alert')).toContainText('Someone changed this just now. Reload the page and try again.');
  });
});
