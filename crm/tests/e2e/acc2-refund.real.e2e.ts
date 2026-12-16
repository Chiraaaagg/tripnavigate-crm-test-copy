import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import {
  FLIGHT, HOTEL, USERS, type UserKey, approveBooking, asUser, configured, confirmedBooking, entityId, freshDeal, noServiceWorker, outbound, popups,
  prepareUsers, q, restoreSwitches, saveSwitches, session, stamp, stubNotifications, switchesOn, ticketBatch, verifiedCash,
} from './acc2-real-support';

/**
 * Accounts Phase 2 test plan 12.4 journey 2, declutter DC1 form (build
 * contract sections 2 and 8). Refunds are a hidden area since the declutter
 * (owner, 3 December 2026): the Deal page has no Refunds card, Accounts ›
 * Refunds answers "Page not found" and every refund server action refuses.
 * Before the change this journey walked a customer refund from the Sales
 * owner's "Ask for a refund" to the Accounts payout, the credit note and the
 * Tally rows; none of those screens can be opened now, so the journey proves
 * what is kept:
 *
 *   - the trip cancellation still runs: the branch Manager opens it, Purchase
 *     and Flight enter their charges, Purchase sends them, the Manager approves
 *     them, and the Sales owner's Deal page shows "Charges approved by the
 *     Manager" (urgent trip_cancelled notices reach Purchase, Sales and
 *     Accounts; pop-ups carry no amount);
 *   - the refund screens cannot be opened, even with the per-entity refunds
 *     switch On for the run: no Refunds card, "Ask for a refund" button or
 *     moved-cards pointer on the Deal page (the Money tab itself stays, with the
 *     receipt Accounts checked), no Refunds menu link and "Page not found" on
 *     Accounts › Refunds and its evidence file link; no refund request exists.
 *
 * The old refund rules stay covered by tests/db/acc2c-refunds.test.ts,
 * tests/db/acc2-cancellation.test.ts and tests/db/acc2c-cancellations.test.ts.
 * Item 5: no outbound request, no service worker.
 */

test.describe.configure({ mode: 'serial' });
test.skip(!configured, 'needs the real local stack (TEST_DATABASE_URL, Supabase URL and keys)');

let secrets: Record<UserKey, string>;
test.beforeAll(async () => {
  await saveSwitches();
  secrets = await prepareUsers();
  await switchesOn();
});
test.afterAll(async () => {
  await restoreSwitches();
});

/** Declutter (contract section 2): a hidden address shows the "Page not found" screen and never sends to sign-in. */
async function expectNotFound(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
  await expect(page, path).not.toHaveURL(/\/sign-in/);
}

test('2. trip cancellation: charges approved by the Manager; refund screens cannot be opened', async ({ browser }) => {
  const ref = `ACC2RF-${stamp}`;
  const dealId = await freshDeal(ref);
  const v = await confirmedBooking(dealId, [['hotel', HOTEL], ['flight', FLIGHT]], 2);
  await approveBooking(dealId, v.versionId);
  const cash = await verifiedCash(dealId, '900000', 2, 'Synthetic Refund Payer');
  const tasks = await q<{ id: string; department: string }>('select id, department from public.fulfilment_tasks where deal_id = $1', [dealId]);
  const hotelTask = tasks.find((t) => t.department === 'purchase')!.id;

  // Purchase cost (so the case needs charges) and a Flight ticket batch (synthetic fixture steps).
  const entity = await entityId();
  const { supplierId } = await asUser<{ supplierId: string }>(USERS.purchase.id, 'select public.supplier_create($1, $2::jsonb) as r', [entity, JSON.stringify({
    name: `E2E Acc2 Stays ${stamp}`, serviceTypes: ['hotel'], city: 'Synthetic City', contactName: null, contactPhone: null, contactEmail: 'desk@example.test',
    paymentTerms: null, supplierKind: 'direct' })]);
  await asUser(USERS.purchase.id, 'select public.purchase_task_claim($1) as r', [hotelTask]);
  const { quoteId } = await asUser<{ quoteId: string }>(USERS.purchase.id, 'select public.purchase_quote_add($1, $2, $3::jsonb) as r', [hotelTask, randomUUID(),
    JSON.stringify({ supplierId, hotelName: 'Synthetic Hotel (e2e)', roomType: null, mealPlan: null, quotedCostPaise: '300000', holdUntil: null,
      cancellationTerms: null })]);
  await asUser(USERS.purchase.id, 'select public.purchase_cost_propose($1, $2, $3, $4::bigint, $5::date, $6, $7) as r', [hotelTask, quoteId, 0, '300000', null,
    null, randomUUID()]);

  const batchId = await ticketBatch(dealId, 2);

  // Sales owner's bell: pop-ups stubbed (granted), only the leader tab pops up.
  const sales = await browser.newContext();
  await stubNotifications(sales, 'granted');
  const salesSession = await session(browser, 'sales', secrets);
  await salesSession.ctx.close();

  // Manager opens the cancellation (urgent trip_cancelled notices).
  const opened = await asUser<{ cancellationId: string }>(USERS.manager.id, 'select public.deal_cancellation_open($1, $2, $3) as r',
    [dealId, 'Synthetic: customer cancelled the trip', randomUUID()]);
  const cancelledTo = (await q<{ r: string }>(`select recipient_user_id as r from public.staff_notices where deal_id = $1 and kind = 'trip_cancelled'`, [dealId]))
    .map((x) => x.r);
  expect(cancelledTo).toEqual(expect.arrayContaining([USERS.purchase.id, USERS.sales.id, USERS.accA.id]));
  // Purchase and Flight enter charges; Purchase sends; the Manager approves.
  await asUser(USERS.purchase.id, 'select public.purchase_cancellation_charge_set($1, $2::bigint, $3::bigint, $4, $5, $6, $7) as r',
    [hotelTask, '50000', '250000', null, null, 0, randomUUID()]);
  await asUser(USERS.flight.id, 'select public.flight_cancellation_charge_set($1, $2::jsonb, $3, $4) as r', [batchId, JSON.stringify({
    airlineChargePaise: '20000', refundExpectedPaise: '0', refundReportedPaise: null, note: 'Synthetic airline fee' }), 0, randomUUID()]);
  const c1 = (await q<{ row_version: number }>('select row_version from public.deal_cancellations where id = $1', [opened.cancellationId]))[0]!;
  await asUser(USERS.purchase.id, 'select public.deal_cancellation_send($1, $2, $3) as r', [opened.cancellationId, c1.row_version, randomUUID()]);
  const c2 = (await q<{ row_version: number }>('select row_version from public.deal_cancellations where id = $1', [opened.cancellationId]))[0]!;
  await asUser(USERS.manager.id, 'select public.deal_cancellation_decide($1, $2, $3, $4, $5) as r', [opened.cancellationId, 'approve', null, c2.row_version,
    randomUUID()]);
  const [decided] = await q<{ status: string; decided_by: string }>('select status, decided_by from public.deal_cancellations where id = $1', [opened.cancellationId]);
  expect(decided).toEqual({ status: 'approved', decided_by: USERS.manager.id });

  // Sales owner: the cancellation card on Services says the charges are approved; nothing on the Deal page leads to a refund.
  const so = await session(browser, 'sales', secrets);
  await stubNotifications(so.ctx, 'granted');
  await so.page.goto(`/app/deals/${dealId}?tab=services#refunds`);
  await expect(so.page.getByRole('region', { name: 'Trip cancellation' })).toContainText('Charges approved by the Manager', { timeout: 30_000 });
  // DC1: the "moved cards" pointer (it pointed at the Money tab's Refunds card) is gone with the card.
  await expect(so.page.locator('[data-slot="deal-moved-cards"]')).toHaveCount(0);
  await expectNotFound(so.page, '/app/accounts/refunds');
  await so.page.goto(`/app/deals/${dealId}?tab=money`);
  const main = so.page.locator('main');
  // Not vacuous: the Money tab is open and shows the receipt Accounts checked.
  await expect(so.page.getByRole('navigation', { name: 'Deal sections' }).getByRole('link', { name: 'Money' })).toHaveAttribute('aria-current', 'page');
  await expect(main).toContainText('Receipts checked by Accounts', { timeout: 30_000 });
  await expect(main).toContainText(cash.receiptNo);
  await expect(so.page.getByRole('heading', { name: 'Refunds' })).toHaveCount(0);
  await expect(so.page.getByRole('button', { name: 'Ask for a refund' })).toHaveCount(0);
  await expect(main).not.toContainText('Money held');
  await expect(so.page.locator('nav[aria-label="Main"] a[href^="/app/accounts/refunds"]')).toHaveCount(0);

  // Accounts: no Refunds menu link; Accounts › Refunds and its evidence file link cannot be opened (refunds switch On for the run).
  const accB = await session(browser, 'accB', secrets);
  await expect(accB.page.locator('nav[aria-label="Main"] a[href^="/app/accounts/refunds"]')).toHaveCount(0);
  await expectNotFound(accB.page, '/app/accounts/refunds');
  const evidence = await accB.page.request.get(`/app/accounts/refunds/evidence/${randomUUID()}`, { maxRedirects: 0 });
  expect(evidence.status(), 'the refund evidence file link answers not found').toBe(404);

  // No refund request was made for the Deal.
  const [requests] = await q<{ n: number }>('select count(*)::int as n from public.customer_refund_requests where deal_id = $1', [dealId]);
  expect(requests!.n).toBe(0);

  // Notices: pop-ups never carry an amount; no service worker.
  const shown = await popups(so.page);
  expect(shown.every((p) => !/₹|[0-9]{5,}/.test(p.body.replace(/RF-[0-9-]+|ACC2RF-[0-9]+/g, '')))).toBe(true);
  await noServiceWorker(so.page);
  await so.ctx.close();
  await accB.ctx.close();
  await sales.close();
});

test('5. no outbound request to any other host during the run', () => {
  expect(outbound).toEqual([]);
});
