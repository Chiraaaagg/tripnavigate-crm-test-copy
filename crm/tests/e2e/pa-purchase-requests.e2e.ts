import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, COMMERCIAL_WORDS, open, pillsHaveIconAndWord } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Payment approval (contract batch 3, sections 8.1 and 8.4), gallery part:
 * the pa- preview states (src/app/preview/[state]/pa-desk-states.tsx,
 * synthetic props and stand-in actions) on the mock `next dev` server.
 *
 *   - Purchase "Payment requests": the figures, "Ask for payment" (drawer,
 *     typed values kept after a refusal), the disabled button with its reason,
 *     the row states in words and icons, Cancel request with "Go back".
 *   - "Payments made" while approval is On: the request number and the
 *     Accounts line in place of the record button.
 *   - Supplier "Bank details": masked number for Purchase, the full number
 *     and "Mark as checked" for Accounts, the form's checks.
 *   - axe at 1440 and 390, one h1, no sideways scroll at 390 and 200 % zoom.
 *
 * The real flow (ask, approve, pay, record) is the lead's journey
 * tests/e2e/pa-payment-approval.real.e2e.ts.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = [
  'pa-task-empty',
  'pa-task-ask',
  'pa-task-pending',
  'pa-task-approved',
  'pa-task-paid',
  'pa-task-returned',
  'pa-task-no-final-rate',
  'pa-task-switched-off',
  'pa-bank-none',
  'pa-bank-add',
  'pa-bank-to-check-purchase',
  'pa-bank-to-check-accounts',
  'pa-bank-typed-by-you',
  'pa-bank-checked',
];

async function openReady(page: Page, state: string) {
  await open(page, state);
  await waitForHydration(page);
}

accessibilitySuite('PA Purchase requests and bank details: accessibility', STATES);

test.describe('PA Purchase: Payment requests card', () => {
  test('figures, the ask button and the empty line; no selling words', async ({ page }) => {
    await openReady(page, 'pa-task-empty');
    const card = page.getByRole('region', { name: 'Payment requests' });
    await expect(card).toContainText('Agreed cost');
    await expect(card).toContainText('Asked or paid so far');
    await expect(card).toContainText('Left to ask for');
    await expect(card).toContainText('No payment asked for yet.');
    for (const word of COMMERCIAL_WORDS) await expect(card).not.toContainText(word);
    await card.getByRole('button', { name: 'Ask for payment' }).click();
    const drawer = page.getByRole('dialog', { name: 'Ask for payment' });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('Hotel · Example Lake Palace, Udaipur · SYN-UDR-301');
    await expect(drawer.getByLabel('Paid to')).toHaveValue('Example Lake Palace (example)');
    await expect(drawer.getByLabel(/^Amount/)).toHaveValue('84000.00');
    await expect(drawer).toContainText('Balance and full payment can be asked for after the supplier confirms.');
    await expect(drawer).toContainText('Nothing is paid yet. The CRM does not send money.');
  });

  test('ask: a missing part is caught on the page; a send shows the done line', async ({ page }) => {
    await openReady(page, 'pa-task-ask');
    const drawer = page.getByRole('dialog', { name: 'Ask for payment' });
    await drawer.getByRole('button', { name: 'Send to the branch Manager' }).click();
    await expect(drawer).toContainText('Choose the part.');
    await expect(drawer.getByLabel(/^Part/)).toBeFocused();
    await drawer.getByLabel(/^Part/).selectOption('deposit');
    await drawer.getByLabel(/^Amount/).fill('25000');
    await drawer.getByRole('button', { name: 'Send to the branch Manager' }).click();
    await expect(drawer).toContainText('Sent to the branch Manager. Nothing is paid yet.');
  });

  test('ask refused: the reason shows on the amount and every typed value stays', async ({ page }) => {
    await openReady(page, 'pa-task-ask-refused');
    const drawer = page.getByRole('dialog', { name: 'Ask for payment' });
    await drawer.getByLabel(/^Part/).selectOption('deposit');
    await drawer.getByLabel(/^Amount/).fill('90000');
    await drawer.getByLabel(/^Note for the Manager and Accounts/).fill('Synthetic note');
    await drawer.getByRole('button', { name: 'Send to the branch Manager' }).click();
    await expect(drawer.getByRole('alert').first()).toContainText('This is more than what is left of the agreed cost.');
    await expect(drawer.getByLabel(/^Part/)).toHaveValue('deposit');
    await expect(drawer.getByLabel(/^Amount/)).toHaveValue('90000');
    await expect(drawer.getByLabel(/^Note for the Manager and Accounts/)).toHaveValue('Synthetic note');
  });

  test('no final rate: the button is aria-disabled and says why', async ({ page }) => {
    await openReady(page, 'pa-task-no-final-rate');
    const card = page.getByRole('region', { name: 'Payment requests' });
    const button = card.getByRole('button', { name: 'Ask for payment' });
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    await expect(button).toHaveAccessibleDescription('Set the final rate first.');
    await expect(card).toContainText('Not known yet');
  });

  test('row states in words and icons; returned offers "Change and send again"', async ({ page }) => {
    await openReady(page, 'pa-task-approved');
    const card = page.getByRole('region', { name: 'Payment requests' });
    await expect(card).toContainText('Approved, bank details to check');
    await expect(card).toContainText('Accounts cannot pay until the supplier’s bank details are checked.');
    await expect(card.getByRole('link', { name: 'Open the supplier' })).toHaveAttribute('href', /\/app\/purchase\/suppliers\/.+\?tab=details#bank-details$/);
    await expect(card).toContainText('Approved, Accounts will pay');
    await pillsHaveIconAndWord(page);

    await openReady(page, 'pa-task-returned');
    const returned = page.getByRole('region', { name: 'Payment requests' });
    await expect(returned).toContainText('Reason: The supplier has not confirmed yet.');
    await expect(returned).toContainText('Sent again as SP-2026-900007.');
    await expect(returned.getByRole('button', { name: 'Change and send again' })).toHaveCount(1);
    await expect(returned).toContainText(/Cancelled by .+ on 11 Dec 2026\./);
  });

  test('cancel request asks first; "Go back" keeps it; confirming says nothing was paid', async ({ page }) => {
    await openReady(page, 'pa-task-pending');
    const card = page.getByRole('region', { name: 'Payment requests' });
    await card.getByRole('button', { name: /^Cancel request/ }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Cancel this payment request?' });
    await expect(dialog).toContainText('Nothing was paid.');
    await dialog.getByRole('button', { name: 'Go back' }).click();
    await expect(dialog).toHaveCount(0);
    await card.getByRole('button', { name: /^Cancel request/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel request' }).click();
    await expect(card.getByRole('status').filter({ hasText: 'Payment request cancelled. Nothing was paid.' })).toBeVisible();
  });

  test('approval Off with live requests: the Off line, the rows still listed', async ({ page }) => {
    await openReady(page, 'pa-task-switched-off');
    const card = page.getByRole('region', { name: 'Payment requests' });
    await expect(card.getByRole('button', { name: 'Ask for payment' })).toHaveAttribute('aria-disabled', 'true');
    await expect(card).toContainText('New payment requests are switched off. The requests below still finish.');
    await expect(card).toContainText('Waiting for the branch Manager');
  });

  test('Payments made while approval is On: request number and the Accounts line', async ({ page }) => {
    await openReady(page, 'pa-task-paid');
    const pm = page.getByRole('region', { name: 'Payments made' });
    await expect(pm).toContainText('· request SP-2026-900004');
    await expect(pm).toContainText('Accounts records these payments after the Manager approves a request.');
    await expect(pm.getByRole('button', { name: 'Record a payment made' })).toHaveCount(0);
  });
});

test.describe('PA supplier: Bank details card', () => {
  test('Purchase sees the last 4 digits only and no "Mark as checked"', async ({ page }) => {
    await openReady(page, 'pa-bank-to-check-purchase');
    const card = page.getByRole('region', { name: 'Bank details' });
    await expect(card).toContainText('To check by Accounts');
    await expect(card).toContainText('ending 4321');
    await expect(card).not.toContainText('50100012344321');
    await expect(card.getByRole('button', { name: 'Mark as checked' })).toHaveCount(0);
  });

  test('Accounts sees the full number, the waiting notice and checks after a confirm', async ({ page }) => {
    await openReady(page, 'pa-bank-to-check-accounts');
    const card = page.getByRole('region', { name: 'Bank details' });
    await expect(card).toContainText('50100012344321');
    await expect(card).toContainText('2 approved payments wait for this check.');
    await card.getByRole('button', { name: 'Mark as checked' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Mark these bank details as checked?' });
    await expect(dialog).toContainText('Check them against the supplier’s cancelled cheque or bank letter first.');
    await dialog.getByRole('button', { name: 'Mark as checked' }).click();
    await expect(card.getByRole('status').filter({ hasText: 'Bank details checked.' })).toBeVisible();
  });

  test('the person who typed them is told another person checks them', async ({ page }) => {
    await openReady(page, 'pa-bank-typed-by-you');
    const card = page.getByRole('region', { name: 'Bank details' });
    await expect(card).toContainText('Typed by you. Another person in Accounts checks them.');
    await expect(card.getByRole('button', { name: 'Mark as checked' })).toHaveCount(0);
  });

  test('the form checks IFSC and the two account numbers before sending', async ({ page }) => {
    await openReady(page, 'pa-bank-add');
    const drawer = page.getByRole('dialog', { name: 'Add bank details' });
    await expect(drawer).toContainText('Accounts checks new details before any payment.');
    await drawer.getByLabel('Account holder name').fill('Example Holder');
    await drawer.getByLabel('Bank name').fill('Example Bank');
    await drawer.getByLabel('IFSC').fill('HDFC1234');
    await drawer.getByLabel('Account number', { exact: true }).fill('12345678');
    await drawer.getByLabel('Account number again').fill('12345679');
    await drawer.getByRole('button', { name: 'Save bank details' }).click();
    await expect(drawer).toContainText('Enter a valid IFSC (for example HDFC0001234).');
    await expect(drawer).toContainText('The two account numbers do not match.');
    await expect(drawer.getByLabel('IFSC')).toBeFocused();
    await drawer.getByLabel('IFSC').fill('HDFC0001234');
    await drawer.getByLabel('Account number again').fill('12345678');
    await drawer.getByRole('button', { name: 'Save bank details' }).click();
    await expect(drawer).toContainText('Bank details saved. Accounts will check them.');
  });
});
