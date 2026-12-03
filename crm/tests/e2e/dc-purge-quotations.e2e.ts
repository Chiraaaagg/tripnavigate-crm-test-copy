import { expect, test } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, open } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Declutter release step 9: the quotation purge page
 * (/app/admin/maintenance/purge-quotations) on the preview gallery. Synthetic
 * dry-run answers and stand-in actions only: not evidence of a real run (the
 * command itself is DB-L's tests/db/dc-quotation-purge.test.ts; the action's
 * guards are tests/unit/dc-purge-quotations.test.ts).
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = ['dc-purge-dry-run', 'dc-purge-refused', 'dc-purge-nothing', 'dc-purge-read-failed', 'dc-purge-no-access'];
const CONFIRM = 'DELETE QUOTATIONS AND ITINERARIES';

accessibilitySuite('DC purge page: accessibility', STATES);

test.describe('DC purge page: dry run', () => {
  test('shows the counts, the bookings whose link is cleared and the stored files; nothing deleted yet', async ({ page }) => {
    await open(page, 'dc-purge-dry-run');
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 2, name: 'Delete old quotations and itineraries' })).toBeVisible();
    await expect(main).toContainText('Bookings stay. Only their link to a quotation is cleared. This cannot be undone.');
    const dry = main.getByRole('region', { name: 'What will be deleted' });
    await expect(dry).toContainText('Nothing has been deleted yet.');
    for (const [label, n] of [
      ['Quotations', '7'],
      ['Quotation versions', '12'],
      ['Itineraries', '2'],
      ['Referral drafts', '3'],
      ['Stored files', '4'],
      ['Booking links to clear (bookings kept)', '2'],
    ] as const) {
      await expect(main.locator('dt', { hasText: new RegExp(`^${label.replace(/[()]/g, '\\$&')}$`) }).locator('xpath=following-sibling::dd[1]'), label).toHaveText(n);
    }
    // Review 1 (R1-01): only booking drafts lose their link; bookings pointing at a quotation otherwise keep it.
    await expect(main.getByRole('heading', { name: 'Bookings whose quotation link will be cleared (2)' })).toBeVisible();
    const bookings = main.getByRole('region', { name: 'Bookings whose quotation link will be cleared', exact: true });
    await expect(bookings.getByRole('row')).toHaveCount(3);
    await expect(bookings.getByRole('row').nth(1)).toContainText('SYN-PRG-001');
    await expect(bookings.getByRole('row').nth(2)).toContainText('SYN-PRG-004');
    await expect(bookings).not.toContainText('superseded');
    await expect(main.getByRole('heading', { name: 'Kept: linked to a confirmed booking' })).toBeVisible();
    for (const [label, n] of [
      ['Quotations kept', '3'],
      ['Quotation versions kept', '4'],
      ['Itineraries kept', '2'],
      ['Referral drafts kept', '1'],
      ['Stored files kept', '3'],
    ] as const) {
      await expect(main.locator('dt', { hasText: new RegExp(`^${label}$`) }).locator('xpath=following-sibling::dd[1]'), label).toHaveText(n);
    }
    const keptRows = main.getByRole('region', { name: 'Bookings that keep their quotation', exact: true }).getByRole('row');
    await expect(keptRows).toHaveCount(5);
    await expect(keptRows.nth(2)).toContainText('superseded');
    await expect(keptRows.nth(4)).toContainText('Kept: linked to a discarded booking');
    await expect(keptRows.nth(1)).toContainText('Kept: linked to a confirmed booking');
    await expect(main.getByRole('heading', { name: 'Stored files that will be deleted (4)' })).toBeVisible();
    await expect(main.getByRole('list', { name: /Stored files that will be deleted/ }).getByRole('listitem')).toHaveCount(4);
    await expect(main).toContainText('rendered-documents / synthetic/entity-1/itinerary-b/render-2.pdf');
    // No em dash in the page's own words.
    expect(await main.innerText()).not.toContain('—');
  });

  test('"Delete permanently" stays disabled until the words are typed exactly', async ({ page }) => {
    await open(page, 'dc-purge-dry-run');
    await waitForHydration(page);
    const form = page.getByRole('form', { name: 'Delete permanently' });
    const button = form.getByRole('button', { name: 'Delete permanently' });
    await expect(button).toBeDisabled();
    await form.getByLabel('Reason, with the owner’s approval').fill('Owner approved on 3 Dec (synthetic)');
    await form.getByLabel(`Type ${CONFIRM} to confirm`).fill(CONFIRM.toLowerCase());
    await expect(button).toBeDisabled();
    await form.getByLabel(`Type ${CONFIRM} to confirm`).fill(CONFIRM);
    await expect(button).toBeEnabled();
  });

  test('after the run: rows and files removed, and the file storage would not delete is listed', async ({ page }) => {
    await open(page, 'dc-purge-dry-run');
    await waitForHydration(page);
    const form = page.getByRole('form', { name: 'Delete permanently' });
    await form.getByLabel('Reason, with the owner’s approval').fill('Owner approved on 3 Dec (synthetic)');
    await form.getByLabel(`Type ${CONFIRM} to confirm`).fill(CONFIRM);
    await form.getByRole('button', { name: 'Delete permanently' }).click();
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Deleted', exact: true })).toBeVisible();
    const doneLine = main.getByRole('status').filter({ hasText: 'Deleted:' });
    await expect(doneLine).toContainText('3 of 4 stored files deleted.');
    await expect(doneLine).toContainText('2 booking links to a quotation cleared.');
    // Review 1 (R1-01): the done line ends with what was kept, and the kept counts stay on the card.
    await expect(doneLine).toContainText(/ Kept: 3 quotations linked to a confirmed booking\.$/);
    await expect(main.getByRole('region', { name: 'Bookings that keep their quotation', exact: true }).getByRole('row')).toHaveCount(5);
    await expect(main.getByRole('alert')).toContainText('Delete these files in Supabase Storage');
    await expect(main.getByRole('list', { name: /Files that could not be deleted/ }).getByRole('listitem')).toHaveText(['rendered-documents / synthetic/entity-1/itinerary-b/render-2.pdf']);
    await expect(page.getByRole('form', { name: 'Delete permanently' })).toHaveCount(0);
  });

  test('a refusal keeps the typed values and says nothing was deleted', async ({ page }) => {
    await open(page, 'dc-purge-refused');
    await waitForHydration(page);
    const form = page.getByRole('form', { name: 'Delete permanently' });
    await form.getByLabel('Reason, with the owner’s approval').fill('Owner approved on 3 Dec (synthetic)');
    await form.getByLabel(`Type ${CONFIRM} to confirm`).fill(CONFIRM);
    await form.getByRole('button', { name: 'Delete permanently' }).click();
    await expect(form.getByRole('alert')).toContainText('Nothing was deleted.');
    await expect(form.getByLabel(`Type ${CONFIRM} to confirm`)).toHaveValue(CONFIRM);
    await expect(form.getByLabel('Reason, with the owner’s approval')).toHaveValue('Owner approved on 3 Dec (synthetic)');
  });

  test('nothing left, a failed read and a person who is not a Super Admin get no delete button', async ({ page }) => {
    for (const [state, text] of [
      ['dc-purge-nothing', 'Nothing to delete.'],
      ['dc-purge-read-failed', 'The counts could not be read just now. Nothing was deleted.'],
      ['dc-purge-no-access', 'Only a Super Admin can open this page.'],
    ] as const) {
      await open(page, state);
      await expect(page.getByRole('main'), state).toContainText(text);
      await expect(page.getByRole('button', { name: 'Delete permanently' }), state).toHaveCount(0);
    }
  });

  test('the page is in no menu: no link points at it', async ({ page }) => {
    await open(page, 'dc-purge-dry-run');
    await expect(page.locator('a[href="/app/admin/maintenance/purge-quotations"]')).toHaveCount(0);
  });
});
