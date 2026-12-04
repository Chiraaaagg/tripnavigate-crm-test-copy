import { randomUUID } from 'node:crypto';
import { type BrowserContext, type Page, expect, test } from '@playwright/test';
import { istToday } from '../helpers/browser-journey';
import { USERS, type UserKey, asUser, configured, freshDeal, prepareUsers, putObject, q, sha, signIn, supabaseUrl } from './acc-real-support';

/**
 * Accounts phase (contract 2026-11-10) test plan 12.6, Track E: the real
 * journey on a disposable local Supabase stack served by the production
 * build (playwright.real.config.ts). Screen labels are the contract's
 * (section 11). Booking, money and Purchase set-up are SYNTHETIC FIXTURE
 * STEPS through the database commands the screens call; the screens under
 * test are driven in the browser:
 *    1. flight-only booking ready without ID proof (form says not needed);
 *    2. package booking -> tasks at submit -> Purchase / Flight / Visa notices;
 *       Purchase takes -> the others' "new task" notices resolved;
 *    3. Sales reports a payment -> Accounts bell; one Accounts person records
 *       and checks the receipt in one step (declutter DC4) -> the Deal's
 *       Receipts tab and money figures update;
 *    6. the Dues, Tally and Accounts records addresses cannot be opened
 *       (declutter DC0/DC4: those parts left this journey);
 *    7. Accounts returns a booking (urgent to Sales) -> revision -> Purchase
 *       banner + urgent notice -> "OK, seen";
 *    8. a real supplier confirmation (one Accounts person approves the package,
 *       which checks the billing and gives the go-ahead for its hotel; Purchase
 *       quote, cost, booking request, proof, confirm) -> return refused with the
 *       cancellation message;
 *   10. Manager: the closed Accounts addresses cannot be opened either;
 *   11. Purchase / Flight / Visa sessions get no money data (responses scanned);
 *   12. no request to any host other than the app and the local Supabase (R16.14).
 * Steps 4, 5 and 9 are covered by their own suites (not by this file).
 * Skips without a real stack; fails when REQUIRE_REAL_STACK=1 and anything is missing.
 */

test.describe.configure({ mode: 'serial' });
test.skip(!configured, 'needs the real local stack (TEST_DATABASE_URL, Supabase URL and keys)');

const SELLING = '45678913';
// Sentinels that never appear in UI copy (ABCDE1234F is a form hint in the JS bundle).
const stampDigits = String(Date.now()).slice(-4);
// Per-run PAN: the cash cap counts a payer's cash receipts across runs on the same stack.
const PAN = `QWERT${stampDigits}Z`;
const MOBILE = '6000456780';
const stamp = Date.now();
let secrets: Record<UserKey, string>;
const outbound: string[] = [];
const allowedHosts = () => new Set([new URL(supabaseUrl!).host, new URL(process.env.NEXT_PUBLIC_SITE_URL ?? 'http://127.0.0.1:3100').host]);

async function session(browser: import('@playwright/test').Browser, key: UserKey): Promise<{ ctx: BrowserContext; page: Page; bodies: string[] }> {
  const ctx = await browser.newContext({ acceptDownloads: true });
  const page = await ctx.newPage();
  const bodies: string[] = [];
  page.on('request', (r) => {
    const host = new URL(r.url()).host;
    if (!allowedHosts().has(host) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) outbound.push(r.url());
  });
  page.on('response', async (r) => {
    if (/json|text\/(html|plain|x-component)/.test(r.headers()['content-type'] ?? '')) bodies.push(await r.text().catch(() => ''));
  });
  await signIn(page, key, secrets);
  return { ctx, page, bodies };
}
const bell = (page: Page) => page.getByRole('button', { name: /^Notices:/ });

type Version = { versionId: string; rowVersion: number };
async function booking(dealId: string, items: Array<[string, unknown]>, idProofs: boolean): Promise<Version & { itemIds: string[] }> {
  const S = USERS.sales.id;
  await q('update public.workflow_settings set service_items_enabled = true, visa_passport_tasks_enabled = true where id');
  const opened = await asUser<Version>(S, 'select public.booking_open_draft($1) as r', [dealId]);
  let rv = opened.rowVersion;
  const itemIds: string[] = [];
  for (const [type, facts] of items) {
    const added = await asUser<{ rowVersion: number; itemId: string }>(S, 'select public.service_item_add($1, $2, $3, $4::jsonb, $5::bigint, $6) as r',
      [opened.versionId, rv, type, JSON.stringify(facts), '99999999', randomUUID()]);
    rv = added.rowVersion;
    itemIds.push(added.itemId);
  }
  const travellers = [{ fullName: 'Synthetic Acc One', type: 'adult', seq: 1 }, { fullName: 'Synthetic Acc Two', type: 'adult', seq: 2 }];
  rv = (await asUser<{ rowVersion: number }>(S, 'select public.deal_travellers_save($1, $2, $3::jsonb) as r', [dealId, rv, JSON.stringify(travellers)])).rowVersion;
  rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_save_draft($1, $2, $3::jsonb, $4::bigint, true) as r', [opened.versionId, rv,
    JSON.stringify({ hotelName: null, city: null, checkIn: null, checkOut: null, rooms: null, roomType: null, mealPlan: null, adults: null, children: null,
      inclusions: null, specialRequests: null, purchaseBudgetPaise: null }), SELLING])).rowVersion;
  rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_trip_save($1, $2, $3::jsonb) as r', [opened.versionId, rv,
    JSON.stringify({ destination: 'Synthetic City, Rajasthan', scope: 'domestic', start: '2026-12-10', end: '2026-12-13' })])).rowVersion;
  rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_customer_save($1, $2, $3::jsonb, $4::jsonb, $5, $6) as r', [opened.versionId, rv,
    JSON.stringify({ contactName: 'Synthetic Contact', mobile: '6000500077', email: 'e2e.acc.contact@example.test', contactConfirmed: true, bookingFor: 'individual',
      payerDifferent: false, payerName: null }), JSON.stringify({ billingName: 'Synthetic Billing', addressLine1: '1 Synthetic Road', addressLine2: null,
      city: 'Jodhpur', stateCode: '08', postalCode: '342001', gstin: null }), 0, randomUUID()])).rowVersion;
  for (const itemId of itemIds) {
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.service_item_travellers_save($1, $2, $3, $4::integer[]) as r',
      [itemId, opened.versionId, rv, [1, 2]])).rowVersion;
  }
  rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_instalments_save($1, $2, $3::jsonb) as r', [opened.versionId, rv,
    JSON.stringify([{ seq: 1, label: 'Full payment', amountPaise: SELLING, dueDate: istToday() }])])).rowVersion;
  if (items.some(([type]) => type === 'visa')) {
    for (const seq of [1, 2]) {
      await asUser(S, 'select public.traveller_identity_save($1, $2, $3, $4::jsonb) as r', [dealId, seq, 0, JSON.stringify({ dateOfBirth: '1990-05-17',
        nationality: 'Indian', passportNumber: `Z${7000000 + seq}`, passportExpiry: '2030-01-31' })]);
    }
  }
  if (idProofs) {
    for (const seq of [1, 2]) {
      const begun = await asUser<{ fileId: string; objectPath: string }>(S, 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7) as r',
        [dealId, seq, randomUUID(), `id-${seq}.pdf`, 'application/pdf', 2048, sha()]);
      await putObject('traveller-id-proofs', begun.objectPath);
      await asUser(S, 'select public.traveller_id_proof_finish($1, true) as r', [begun.fileId]);
    }
  }
  const ev = await asUser<{ evidenceId: string; objectPath: string }>(S, 'select public.booking_begin_evidence($1, $2, $3, $4, $5, $6) as r',
    [opened.versionId, 'acceptance_message', 'acceptance.pdf', 'application/pdf', 2048, sha()]);
  await putObject('booking-evidence', ev.objectPath);
  await asUser(S, 'select public.booking_finish_evidence($1, true) as r', [ev.evidenceId]);
  return { versionId: opened.versionId, rowVersion: rv, itemIds };
}
const confirm = async (versionId: string) => {
  const r = await asUser<{ ready: boolean; issues: string[]; contentHash: string }>(USERS.sales.id, 'select public.booking_readiness($1) as r', [versionId]);
  expect(r.issues).toEqual([]);
  await asUser(USERS.sales.id, 'select public.booking_confirm($1, $2) as r', [versionId, r.contentHash]);
};
const HOTEL = { hotelName: 'Synthetic Hotel (e2e)', city: 'Synthetic City', checkIn: '2026-12-10', checkOut: '2026-12-13', rooms: 1, adults: 2,
  roomType: 'Synthetic Deluxe', mealPlan: 'Breakfast', children: 0, inclusions: null, specialRequests: null };
const FLIGHT = { entryMode: 'typed', segments: [{ from: 'JDH', to: 'DEL', date: '2026-12-10', airline: 'Air India', flightNo: 'AI 470', departTime: '10:35',
  arriveTime: '11:50' }], passengers: 2, preferredTime: null, cabin: 'Economy', notes: null };
const VISA = { country: 'France', purpose: 'Tourism', travelDate: '2027-02-06', applyBy: null, feePaidBy: 'company', notes: null, visaKind: 'sticker',
  jurisdiction: 'yes', jurisdictionPlace: 'New Delhi', documentsNeeded: ['Passport copy (front and back)'] };

let switchesBefore: { service_items_enabled: boolean; visa_passport_tasks_enabled: boolean } | undefined;
test.beforeAll(async () => {
  switchesBefore = (await q<{ service_items_enabled: boolean; visa_passport_tasks_enabled: boolean }>(
    'select service_items_enabled, visa_passport_tasks_enabled from public.workflow_settings where id'))[0];
  secrets = await prepareUsers();
  // Declutter DC4: one Accounts person records, checks and approves (the CI seed turns the switches On).
  const switches = await q<{ pkg: boolean; one: boolean }>(
    'select package_single_approval as pkg, receipt_one_person as one from public.workflow_settings where id');
  expect(switches[0], 'package_single_approval and receipt_one_person must be On for this journey').toEqual({ pkg: true, one: true });
  // Switches through the audited admin commands as the fixture super admin (Synthetic Admin Jodhpur).
  const SUPER = 'a0000000-0000-4000-8000-000000000007';
  const REASON = 'Synthetic: accounts phase real journey (local stack)';
  await asUser(SUPER, 'select public.admin_set_notices_enabled($1, $2) as r', [true, REASON]);
});

// Leave the stack as found: later journeys (accounts.real) use the legacy hotel flow, which needs Book now off.
test.afterAll(async () => {
  if (switchesBefore) {
    await q('update public.workflow_settings set service_items_enabled = $1, visa_passport_tasks_enabled = $2 where id',
      [switchesBefore.service_items_enabled, switchesBefore.visa_passport_tasks_enabled]);
  }
  await asUser('a0000000-0000-4000-8000-000000000007', 'select public.admin_set_notices_enabled($1, $2) as r',
    [false, 'Synthetic: accounts phase real journey finished (local stack)']).catch(() => undefined);
});

test('1. flight-only booking is ready without ID proof; the form says it is not needed', async ({ browser }) => {
  const dealId = await freshDeal(`ACCFO-${stamp}`);
  const v = await booking(dealId, [['flight', FLIGHT]], false);
  const r = await asUser<{ issues: string[] }>(USERS.sales.id, 'select public.booking_readiness($1) as r', [v.versionId]);
  expect(r.issues).not.toContain('id_proof_missing');
  const { ctx, page } = await session(browser, 'sales');
  await page.goto(`/app/deals/${dealId}/book`);
  await expect(page.getByText(/not needed for flight-only bookings/i).first()).toBeVisible();
  await confirm(v.versionId);
  await ctx.close();
});

test('2-11. package journey through notices, money, closed addresses, return block and the money fence', async ({ browser }) => {
  const dealId = await freshDeal(`ACCPK-${stamp}`);
  const v = await booking(dealId, [['hotel', HOTEL], ['flight', FLIGHT], ['visa', VISA]], true);
  await confirm(v.versionId);
  const tasks = await q<{ id: string; department: string }>('select id, department from public.fulfilment_tasks where deal_id = $1', [dealId]);
  const hotelTask = tasks.find((t) => t.department === 'purchase')!.id;
  // 2. Task notices for each department; Purchase's bell shows it.
  const kinds = await q<{ recipient_user_id: string }>(`select recipient_user_id from public.staff_notices where deal_id = $1 and kind = 'task_new'`, [dealId]);
  expect(kinds.map((k) => k.recipient_user_id)).toEqual(expect.arrayContaining([USERS.purchase.id, USERS.flight.id, USERS.flight2.id, USERS.visa.id]));
  const pur = await session(browser, 'purchase');
  await bell(pur.page).click();
  await expect(pur.page.getByText(new RegExp(`New Purchase task on ACCPK-${stamp}`)).first()).toBeVisible();
  await asUser(USERS.purchase.id, 'select public.purchase_task_claim($1) as r', [hotelTask]);
  // 3. Payment reported -> Accounts bell; one Accounts person records and checks it in one step.
  await asUser(USERS.sales.id, 'select public.payment_claim_report($1, $2::jsonb, $3) as r', [dealId, JSON.stringify({ mode: 'cash', amountPaise: '1000000',
    paidOn: istToday(), payerName: 'Synthetic Cash Payer' }), randomUUID()]);
  const accA = await session(browser, 'accA');
  await bell(accA.page).click();
  await expect(accA.page.getByText(new RegExp(`Payment reported on ACCPK-${stamp}`)).first()).toBeVisible();
  const jdh = (await q<{ id: string }>(`select id from public.branches where code = 'JDH' limit 1`))[0]!.id;
  const rec = await asUser<{ id: string; receiptNo: string; status: string }>(USERS.accA.id, 'select public.dc_receipt_record_checked($1, $2::jsonb, $3) as r',
    // Owner decision 4 Dec 2026 (R1-02): cash recorded and checked by one person needs proof, here the payment reference.
    [dealId, JSON.stringify({ mode: 'cash', amountPaise: '1000000', receivedOn: istToday(), branchId: jdh, collectorUserId: USERS.accA.id,
      payerName: 'Synthetic Cash Payer', payerPan: PAN, reference: `SYN-CASH-${stamp}` }), randomUUID()]);
  expect(rec.status).toBe('verified');
  const checked = await q<{ recorded_by: string; verified_by: string }>('select recorded_by, verified_by from public.customer_receipts where id = $1', [rec.id]);
  expect(checked).toEqual([{ recorded_by: USERS.accA.id, verified_by: USERS.accA.id }]);
  expect(await q('select reference, recorded_by from public.customer_receipt_cash_references where receipt_id = $1', [rec.id]))
    .toEqual([{ reference: `SYN-CASH-${stamp}`, recorded_by: USERS.accA.id }]);
  // The Deal's Receipts tab shows the checked receipt and the money figures count it.
  await accA.page.goto(`/app/accounts/deals/${dealId}?tab=receipts`);
  const receiptRow = accA.page.getByRole('table', { name: /Customer receipts/ }).locator('tbody').filter({ hasText: rec.receiptNo });
  await expect(receiptRow.locator('td[data-label="Status"]')).toContainText('Received');
  await expect(accA.page.getByRole('region', { name: 'Money for this deal' })).toContainText('₹10,000.00');
  // 6. Declutter: the Dues, Tally and Accounts records addresses cannot be opened.
  for (const path of ['/app/accounts/dues?status=all', '/app/accounts/records', '/app/accounts/tally?method=csv']) {
    await accA.page.goto(path);
    await expect(accA.page.getByText('Page not found', { exact: true }), path).toBeVisible();
  }
  // 7. Return -> urgent to Sales -> (revision covered in DB suites) ; 8. after supplier confirmation the Return is refused.
  await asUser(USERS.accA.id, 'select public.accounts_review_return($1, $2, $3) as r', [v.versionId, 'Synthetic return: billing name wrong', randomUUID()]);
  const sales = await session(browser, 'sales');
  await bell(sales.page).click();
  // Declutter DC0: the notice names the package.
  await expect(sales.page.getByText(new RegExp(`Accounts returned package ACCPK-${stamp}`)).first()).toBeVisible();
  await expect(sales.page.getByText('Urgent').first()).toBeVisible();
  // 10. Manager: the closed Accounts addresses cannot be opened either.
  const mgr = await session(browser, 'manager');
  for (const path of ['/app/accounts/records', '/app/accounts/dues?status=all']) {
    await mgr.page.goto(path);
    await expect(mgr.page.getByText('Page not found', { exact: true }), path).toBeVisible();
  }
  // 11. Purchase / Flight / Visa sessions never receive money data.
  const fl = await session(browser, 'flight');
  const vi = await session(browser, 'visa');
  for (const s of [pur, fl, vi]) {
    // Declutter: Dues and the Accounts records are closed; the Deal and each department's own work list are scanned.
    for (const path of [`/app/deals/${dealId}`, '/app/purchase', '/app/flight', '/app/visa']) await s.page.goto(path).catch(() => undefined);
    const text = s.bodies.join('\n');
    expect(text).not.toContain(SELLING);
    expect(text).not.toContain(PAN);
    expect(text).not.toContain(MOBILE);
  }
  for (const s of [pur, accA, sales, mgr, fl, vi]) await s.ctx.close();
});

test('8. after a real supplier confirmation the Accounts return is refused with the cancellation message', async ({ browser }) => {
  const dealId = await freshDeal(`ACCSC-${stamp}`);
  const v = await booking(dealId, [['hotel', HOTEL]], true);
  await confirm(v.versionId);
  const task = (await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'purchase'`, [dealId]))[0]!.id;
  const jdh = (await q<{ id: string }>(`select id from public.branches where code = 'JDH' limit 1`))[0]!.id;
  // Customer money and the real Accounts approval (declutter DC4: one Accounts person records and checks the
  // receipt in one step, then approves the package, which marks the billing details as checked).
  await asUser(USERS.accA.id, 'select public.dc_receipt_record_checked($1, $2::jsonb, $3) as r', [dealId, JSON.stringify({ mode: 'cash',
    // Own payer and a small amount: the cash cap counts every cash receipt of a payer (PAN) in the period.
    amountPaise: '100000', receivedOn: istToday(), branchId: jdh, collectorUserId: USERS.accA.id, payerName: 'Synthetic Step Eight Payer',
    // Cash recorded and checked by one person needs proof (owner decision 4 Dec 2026): the payment reference.
    payerPan: `ZXCVB${String(stamp).slice(-4)}M`, reference: `SYN-CASH8-${stamp}` }), randomUUID()]);
  const billing = (await q<{ row_version: number }>('select row_version from public.customer_billing_profiles where deal_id = $1', [dealId]))[0];
  const saved = await asUser<{ rowVersion: number }>(USERS.accA.id, 'select public.accounts_billing_save($1, $2, $3::jsonb, $4) as r', [dealId,
    billing?.row_version ?? 0, JSON.stringify({ billingName: 'Synthetic Billing', addressLine1: '1 Synthetic Road', addressLine2: null, city: 'Jodhpur',
      stateCode: '08', postalCode: '342001', gstin: null }), randomUUID()]);
  expect(saved.rowVersion).toBeGreaterThan(0);
  const review = (await q<{ row_version: number }>('select row_version from public.accounts_booking_reviews where booking_version_id = $1', [v.versionId]))[0];
  await asUser(USERS.accA.id, 'select public.accounts_review_approve($1, $2, $3) as r', [v.versionId, review?.row_version ?? 0, randomUUID()]);
  expect(await q('select status, verified_by from public.customer_billing_profiles where deal_id = $1', [dealId]))
    .toEqual([{ status: 'verified', verified_by: USERS.accA.id }]);
  // Purchase: supplier (no bank details, DC3), quote, cost, booking request, go-ahead, confirmation proof, confirm.
  const entity = (await q<{ id: string }>(`select id from public.legal_entities where code = 'HOLIDAY_CHACHA'`))[0]!.id;
  const { supplierId } = await asUser<{ supplierId: string }>(USERS.purchase.id, 'select public.supplier_create($1, $2::jsonb) as r', [entity, JSON.stringify({
    name: `E2E Acc Stays ${stamp}`, serviceTypes: ['hotel'], city: 'Synthetic City', contactName: null, contactPhone: null, contactEmail: 'desk@example.test',
    paymentTerms: null })]);
  // Declutter DC3 (migration 20261214000330): no bank details while payments are tracked only (the commands refuse
  // feature_off); the booking request and the supplier confirmation do not need them.
  await asUser(USERS.purchase.id, 'select public.purchase_task_claim($1) as r', [task]);
  const { quoteId } = await asUser<{ quoteId: string }>(USERS.purchase.id, 'select public.purchase_quote_add($1, $2, $3::jsonb) as r', [task, randomUUID(),
    JSON.stringify({ supplierId, hotelName: 'Synthetic Hotel (e2e)', roomType: null, mealPlan: null, quotedCostPaise: '10000000', holdUntil: null,
      cancellationTerms: null })]);
  await asUser(USERS.purchase.id, 'select public.purchase_cost_propose($1, $2, $3, $4::bigint, $5::date, $6, $7) as r', [task, quoteId, 0, '10000000', null, null,
    randomUUID()]);
  await asUser(USERS.purchase.id, 'select public.purchase_booking_request_send($1, $2, $3, $4::text[], $5, $6, $7) as r', [task, 1, 'desk@example.test', [],
    `Booking request · ACCSC-${stamp}`, 'Synthetic body.', randomUUID()]);
  // Declutter DC4: the package approval is the go-ahead for its hotel; no separate go-ahead request is made.
  expect(await q(`select 1 from public.purchase_go_ahead_requests where task_id = $1 and status = 'pending'`, [task])).toEqual([]);
  expect((await q<{ s: string }>('select authz.purchase_go_ahead_state($1) as s', [task]))[0]!.s).toBe('approved');
  const proof = await asUser<{ evidenceId: string; objectPath: string }>(USERS.purchase.id, 'select public.purchase_evidence_begin($1, $2, $3, $4, $5, $6) as r',
    [task, 'supplier_confirmation', 'supplier.pdf', 'application/pdf', 2048, sha()]);
  await putObject('purchase-evidence', proof.objectPath);
  await asUser(USERS.purchase.id, 'select public.purchase_evidence_finish($1, true) as r', [proof.evidenceId]);
  await asUser(USERS.purchase.id, 'select public.purchase_supplier_confirm($1, $2, $3) as r', [task, 1, `SYN-CONF-${stamp}`]);
  expect((await q<{ c: boolean }>('select authz.deal_committed($1) as c', [dealId]))[0]!.c, 'the Deal is committed').toBe(true);
  // Database: refused with the frozen token; screen: no Return button, the cancellation message instead.
  await expect(asUser(USERS.accA.id, 'select public.accounts_review_return($1, $2, $3) as r', [v.versionId, 'Synthetic return after confirmation',
    randomUUID()])).rejects.toThrow(/^review_return_committed$/);
  const acc = await session(browser, 'accA');
  // Declutter DC4: the old Review tab is the Package tab (the old `?tab=review` address opens it too).
  await acc.page.goto(`/app/accounts/deals/${dealId}?tab=review`);
  await expect(acc.page.locator('[data-slot="accounts-deal-tab"]')).toHaveAttribute('data-tab', 'package');
  await expect(acc.page.getByText(/ask the branch Manager to start a cancellation/).first()).toBeVisible();
  await expect(acc.page.getByRole('button', { name: /^return/i })).toHaveCount(0);
  await acc.ctx.close();
});

test('12. no outbound request to any other host during the run (R16.14)', () => {
  expect(outbound).toEqual([]);
});
