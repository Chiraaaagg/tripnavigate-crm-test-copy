import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { COMMERCIAL_WORDS, accessibilitySuite, axe, cspSuite, open, pillsHaveIconAndWord } from './b11-helpers';

/**
 * Issues batch 6 (contract-batch6-billing.md 10.3 and 10.4, frozen
 * 16 December 2026) through the design-preview gallery
 * (src/app/preview/[state]/b6-vouchers-states.tsx): the Deal page "Hotel
 * vouchers" card (one "Send to customer" with a confirmation, a closed
 * reason per database gate code, switch Off shows files only, read only for
 * Accounts, each send outcome), the Purchase "Customer voucher" panel with
 * the `sales_sends_voucher` switch On and Off and the Off drain, the
 * read-only "Price per service" table and the "Completed" chip. Synthetic
 * view models and stand-in actions that read and write nothing: interaction
 * evidence only.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const CARD_STATES = [
  'b6-vouchers-ready',
  'b6-vouchers-confirm-open',
  'b6-vouchers-confirm-refused',
  'b6-vouchers-queued',
  'b6-vouchers-quiet-hours',
  'b6-vouchers-message-off',
  'b6-vouchers-already-sent',
  'b6-vouchers-not-deliverable',
  'b6-vouchers-not-queued',
  'b6-vouchers-sent',
  'b6-vouchers-balance-due',
  'b6-vouchers-payment-to-check',
  'b6-vouchers-cheque-not-cleared',
  'b6-vouchers-not-approved',
  'b6-vouchers-cancelled',
  'b6-vouchers-switch-off',
  'b6-vouchers-read-only',
  'b6-vouchers-none-uploaded',
  'b6-vouchers-failed',
  'b6-vouchers-reopened',
  'b6-vouchers-error',
];
const PURCHASE_STATES = [
  'b6-vouchers-purchase-on',
  'b6-vouchers-purchase-on-upload-open',
  'b6-vouchers-purchase-on-marked',
  'b6-vouchers-purchase-off',
  'b6-vouchers-purchase-drain',
  'b6-vouchers-purchase-drain-done',
];
const TABLE_STATES = ['b6-sp-table-accounts', 'b6-sp-table-discount', 'b6-sp-table-no-cost', 'b6-sp-table-empty'];
const CHIP_STATES = ['b6-completed-chip', 'b6-completed-open'];
const STATES = [...CARD_STATES, ...PURCHASE_STATES, ...TABLE_STATES, ...CHIP_STATES];

accessibilitySuite('Batch 6 vouchers, prices table and chip: accessibility', STATES);
cspSuite('Batch 6 vouchers, prices table and chip: production style policy', STATES);

const main = (page: Page) => page.locator('main');
const card = (page: Page) => main(page).locator('#hotel-vouchers');
const dialog = (page: Page) => page.getByRole('dialog');
const sendButton = (page: Page) => card(page).getByRole('button', { name: 'Send to customer' });
const QUEUED = /Queued for the customer\. The state of each voucher shows below\.|Queued\. It goes out at 8:00 in the morning\./;

test.describe('Deal page: Hotel vouchers card', () => {
  test('lists each hotel with its stay, the file line with "Open", and the state per channel; no amount', async ({ page }) => {
    await open(page, 'b6-vouchers-ready');
    const c = card(page);
    await expect(c.getByRole('heading', { level: 2, name: 'Hotel vouchers' })).toBeVisible();
    await expect(c).toContainText('2 of 3 vouchers ready');
    const hotels = c.getByRole('list', { name: 'Hotels of this Deal' }).getByRole('listitem');
    await expect(hotels).toHaveCount(3);
    await expect(hotels.nth(0)).toContainText('Sample Hill Resort, Mount Abu · 20 to 22 Dec');
    await expect(hotels.nth(0)).toContainText('Voucher marked ready by Purchase on 18 Dec');
    const link = hotels.nth(0).getByRole('link', { name: /^Open/ });
    await expect(link).toHaveAttribute('href', '/app/deals/voucher-file/a0006201-0000-4000-8000-000000006201');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(hotels.nth(0)).toContainText('Not sent yet');
    await expect(hotels.nth(2)).toContainText('Sample Desert Camp, Jaisalmer · 30 Dec to 2 Jan');
    await expect(hotels.nth(2)).toContainText('Purchase has not uploaded the voucher yet');
    await expect(hotels.nth(2).getByRole('link')).toHaveCount(0);
    await expect(c).not.toContainText('₹');
    await pillsHaveIconAndWord(page);
  });

  test('"Send to customer" asks first, posts every ready unsent voucher, and says it is queued (keyboard only)', async ({ page }) => {
    await open(page, 'b6-vouchers-ready');
    await sendButton(page).focus();
    await page.keyboard.press('Enter');
    const d = dialog(page);
    await expect(d.getByRole('heading', { name: 'Send 2 hotel vouchers to the customer by e-mail and WhatsApp?' })).toBeVisible();
    await expect(d).toContainText('Sample Hill Resort, Mount Abu, Sample Lake Hotel, Udaipur.');
    await expect(d.locator('input[type="hidden"][name="dealId"]')).toHaveValue('a0006001-0000-4000-8000-000000006001');
    await expect(d.locator('input[type="hidden"][name="evidenceIds"]')).toHaveCount(2);
    await expect(d.locator('input[type="hidden"][name="requestId"]')).toHaveCount(1);
    expect(await axe(page)).toEqual([]);
    await d.getByRole('button', { name: 'Send' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(card(page).getByRole('status')).toContainText(QUEUED, { timeout: 15_000 });
  });

  test('"Not now" closes the dialog, sends nothing and returns focus to the button', async ({ page }) => {
    await open(page, 'b6-vouchers-ready');
    await sendButton(page).click();
    await dialog(page).getByRole('button', { name: 'Not now' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(sendButton(page)).toBeFocused();
    await expect(card(page).getByRole('status')).toHaveText('');
  });

  test('a refusal keeps the dialog open with the reason', async ({ page }) => {
    await open(page, 'b6-vouchers-confirm-refused');
    await expect(dialog(page)).toContainText('Balance still due. The voucher can be sent when the Deal is fully paid.');
    await expect(dialog(page).getByRole('button', { name: 'Send' })).toBeVisible();
  });

  const GATES: Array<[string, string]> = [
    ['b6-vouchers-balance-due', 'Balance still due. The voucher can be sent when the Deal is fully paid.'],
    ['b6-vouchers-payment-to-check', 'A payment is waiting for Accounts to check.'],
    ['b6-vouchers-cheque-not-cleared', 'A cheque has not cleared yet.'],
    ['b6-vouchers-not-approved', 'Accounts has not approved this package yet.'],
    ['b6-vouchers-cancelled', 'This booking is being cancelled.'],
    ['b6-vouchers-read-only', 'Only the Deal’s Sales person or the branch Manager sends vouchers.'],
    ['b6-vouchers-none-uploaded', 'Purchase has not marked a voucher ready yet.'],
    ['b6-vouchers-sent', 'Every voucher that is ready has been sent.'],
    // Review M3: a failed send and a reopened hotel task are not "has been sent".
    ['b6-vouchers-failed', 'The last send failed. Use “Send again” on the Messages to customer card.'],
    ['b6-vouchers-reopened', 'Purchase reopened this hotel booking. The voucher can be sent once the supplier confirms it again.'],
  ];
  for (const [state, reason] of GATES) {
    test(`closed button stays visible with one reason: ${state}`, async ({ page }) => {
      await open(page, state);
      const b = sendButton(page);
      await expect(b).toHaveAttribute('aria-disabled', 'true');
      await expect(card(page)).toContainText(reason);
      // Playwright will not click an aria-disabled button; a keyboard user can still press it and nothing opens.
      await b.focus();
      await page.keyboard.press('Enter');
      await expect(dialog(page)).toHaveCount(0);
    });
  }

  test('switch Off: the files and their message state only, no button', async ({ page }) => {
    await open(page, 'b6-vouchers-switch-off');
    await expect(card(page).getByRole('listitem').first()).toContainText('Sent');
    await expect(card(page).getByRole('button')).toHaveCount(0);
  });

  test('outcomes: queued, quiet hours, message Off, already sent', async ({ page }) => {
    await open(page, 'b6-vouchers-queued');
    await expect(card(page).getByRole('status')).toContainText('Queued for the customer. The state of each voucher shows below.');
    await open(page, 'b6-vouchers-quiet-hours');
    await expect(card(page).getByRole('status')).toContainText('Queued. It goes out at 8:00 in the morning.');
    await open(page, 'b6-vouchers-message-off');
    await expect(card(page).getByRole('status')).toContainText('The hotel voucher message is switched Off in Settings. Nothing was sent.');
    await open(page, 'b6-vouchers-already-sent');
    await expect(card(page).getByRole('status')).toContainText('These vouchers were already sent.');
    await open(page, 'b6-vouchers-not-deliverable');
    await expect(card(page).getByRole('status')).toContainText('Not sent: the customer has no usable email or WhatsApp, or has opted out.');
    await open(page, 'b6-vouchers-not-queued');
    await expect(card(page).getByRole('status')).toContainText('Not sent: the message could not be queued. Try again.');
  });

  test('a read that failed says so and changes nothing', async ({ page }) => {
    await open(page, 'b6-vouchers-error');
    await expect(card(page)).toContainText('The hotel vouchers could not be loaded just now. Nothing was changed. Reload the page.');
    await expect(card(page).getByRole('button')).toHaveCount(0);
  });
});

test.describe('Purchase: Customer voucher panel', () => {
  test('switch On: the panel says Sales sends the voucher once the Deal is fully paid', async ({ page }) => {
    await open(page, 'b6-vouchers-purchase-on');
    await expect(main(page)).toContainText('The hotel voucher Sales sends to the customer once the Deal is fully paid. Upload it, check it, then press “Ready for customer”.');
    await expect(main(page).getByText('Ready, not sent')).toHaveCount(0);
    await open(page, 'b6-vouchers-purchase-on-upload-open');
    await expect(dialog(page)).toContainText('The file is private. Sales sends it to the customer after you press “Ready for customer”.');
  });

  test('switch On: "Ready for customer" says exactly "Voucher marked ready. Sales will send it." once (review M2)', async ({ page }) => {
    await open(page, 'b6-vouchers-purchase-on-marked');
    const line = main(page).locator('#customer-voucher').getByRole('status').filter({ hasText: 'Voucher marked ready' });
    await expect(line).toHaveText('Voucher marked ready. Sales will send it.');
    await open(page, 'b6-vouchers-purchase-on');
    await main(page).getByRole('button', { name: 'Ready for customer: synthetic-hill-resort-room-2.pdf' }).click();
    await expect(main(page).locator('#customer-voucher').getByRole('status').filter({ hasText: 'Voucher marked ready' })).toHaveText('Voucher marked ready. Sales will send it.', { timeout: 15_000 });
  });

  test('switch Off: today’s words; a ready file with no message shows "Ready, not sent" and sends again', async ({ page }) => {
    await open(page, 'b6-vouchers-purchase-off');
    await expect(main(page)).toContainText('The CRM sends it; you see only whether it went.');
    await expect(main(page).getByText('Ready, not sent')).toHaveCount(0);
    await open(page, 'b6-vouchers-purchase-drain');
    const drain = main(page).locator('[data-slot="voucher-not-sent"]');
    await expect(drain).toContainText('Ready, not sent');
    await drain.getByRole('button', { name: 'Send to customer: synthetic-hill-resort-voucher.pdf' }).click();
    await expect(drain.getByRole('status')).toHaveText('Queued for the customer.', { timeout: 15_000 });
    await open(page, 'b6-vouchers-purchase-drain-done');
    await expect(main(page).locator('[data-slot="voucher-not-sent"]').getByRole('status')).toHaveText('Queued for the customer.');
  });

  for (const state of PURCHASE_STATES) {
    test(`no selling price, money or amount reaches Purchase: ${state}`, async ({ page }) => {
      await open(page, state);
      const text = await main(page).innerText();
      expect(text).not.toContain('₹');
      for (const word of COMMERCIAL_WORDS) expect(text, `${state}: ${word}`).not.toMatch(word);
    });
  }
});

test.describe('Read-only Price per service table', () => {
  test('one row per service and traveller type, with cost, markup, selling price, travellers and total', async ({ page }) => {
    await open(page, 'b6-sp-table-accounts');
    const t = main(page).locator('[data-slot="service-prices-table"]');
    await expect(t.getByRole('heading', { name: 'Price per service' })).toBeVisible();
    for (const col of ['Service', 'Row', 'Cost', 'Markup', 'Selling price', 'Travellers', 'Total']) await expect(t.getByRole('columnheader', { name: col })).toBeVisible();
    await expect(t.getByRole('row')).toHaveCount(5);
    await expect(t).toContainText('Whole stay');
    await expect(t).toContainText('Adult');
    await expect(t).toContainText('Deal selling total');
    await expect(t.getByRole('textbox')).toHaveCount(0);
    await expect(t.getByRole('button')).toHaveCount(0);
  });

  test('a discount is its own line naming the service, under the services total', async ({ page }) => {
    await open(page, 'b6-sp-table-discount');
    const t = main(page).locator('[data-slot="service-prices-table"]');
    await expect(t).toContainText('Services');
    // The line names the service as the table does ("Hotel 1", contract 10.1 and 10.2), not the hotel.
    await expect(t).toContainText('Discount on Hotel 1');
    await expect(t).toContainText('minus');
  });

  test('no cost typed and nothing priced say so in words', async ({ page }) => {
    await open(page, 'b6-sp-table-no-cost');
    const t = main(page).locator('[data-slot="service-prices-table"]');
    await expect(t).toContainText('Not typed');
    await expect(t).toContainText('Not priced');
    await expect(t).toContainText('Not worked out yet');
    await open(page, 'b6-sp-table-empty');
    await expect(main(page).locator('[data-slot="service-prices-table"]')).toContainText('No service is priced yet.');
  });
});

test.describe('Completed chip', () => {
  test('a completed Deal shows the chip with icon and word; an open one shows none', async ({ page }) => {
    await open(page, 'b6-completed-chip');
    const chips = main(page).locator('[data-slot="deal-completed"]');
    await expect(chips.first()).toContainText('Completed');
    await expect(chips.nth(1)).toContainText(/Completed on .*26.*Dec/);
    await pillsHaveIconAndWord(page);
    await open(page, 'b6-completed-open');
    await expect(main(page).locator('[data-slot="deal-completed"]')).toHaveCount(0);
  });
});
