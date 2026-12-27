import { randomUUID } from 'node:crypto';
import { type Browser, type BrowserContext, type Page, expect, test } from '@playwright/test';
import { istToday } from '../helpers/browser-journey';
import { USERS, type UserKey, asUser, configured, freshDeal, prepareUsers, putObject, q, sha, signIn } from './acc-real-support';

/**
 * Declutter DC4 (build contract section 8, owner answer Q5): one "Approve
 * package" for every hotel, on a disposable local Supabase stack served by the
 * production build (playwright.real.config.ts).
 *
 *   1. Sales submits a package with two hotels (SYNTHETIC FIXTURE STEP through
 *      the database commands the Book now screens call), with billing details.
 *   2. Before the approval Purchase cannot send a booking request for either
 *      hotel (go_ahead_missing); Sales cannot approve its own package.
 *   3. One Accounts person opens Packages to approve in the browser (Hotels 2),
 *      opens the package and approves it once: the billing details are marked
 *      as checked by the same click, and Purchase is told it may book both
 *      hotels (no amount).
 *   4. Purchase sends the booking request and confirms every hotel with no
 *      separate go-ahead request; the Deal is committed. Purchase pages carry
 *      no selling price.
 *
 * Synthetic data only (acc-real-support.ts users, run-tagged Deal). Skips
 * without a real stack; fails when REQUIRE_REAL_STACK=1 and anything is missing.
 */

test.describe.configure({ mode: 'serial' });
test.skip(!configured, 'needs the real local stack (TEST_DATABASE_URL, Supabase URL and keys)');

const SELLING = '56789124';
const stamp = Date.now();
const REF = `DCPKG-${stamp}`;
let secrets: Record<UserKey, string>;
let switchesBefore: { service_items_enabled: boolean } | undefined;

async function session(browser: Browser, key: UserKey): Promise<{ ctx: BrowserContext; page: Page; bodies: string[] }> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const bodies: string[] = [];
  page.on('response', async (r) => {
    if (/json|text\/(html|plain|x-component)/.test(r.headers()['content-type'] ?? '')) bodies.push(await r.text().catch(() => ''));
  });
  await signIn(page, key, secrets);
  return { ctx, page, bodies };
}

const HOTELS = [
  { hotelName: 'Synthetic Lake Hotel (dc4)', city: 'Synthetic City', checkIn: '2026-12-10', checkOut: '2026-12-12', rooms: 1, adults: 2,
    roomType: 'Synthetic Deluxe', mealPlan: 'Breakfast', children: 0, inclusions: null, specialRequests: null },
  { hotelName: 'Synthetic Hill Hotel (dc4)', city: 'Synthetic Hills', checkIn: '2026-12-12', checkOut: '2026-12-14', rooms: 1, adults: 2,
    roomType: 'Synthetic Suite', mealPlan: 'Breakfast', children: 0, inclusions: null, specialRequests: null },
];

/** SYNTHETIC FIXTURE STEP: Sales builds and submits a two-hotel package through the Book now database commands. */
async function salesSubmitsPackage(dealId: string): Promise<string> {
  const S = USERS.sales.id;
  await q('update public.workflow_settings set service_items_enabled = true where id');
  const opened = await asUser<{ versionId: string; rowVersion: number }>(S, 'select public.booking_open_draft($1) as r', [dealId]);
  let rv = opened.rowVersion;
  const itemIds: string[] = [];
  for (const facts of HOTELS) {
    const added = await asUser<{ rowVersion: number; itemId: string }>(S, 'select public.service_item_add($1, $2, $3, $4::jsonb, $5::bigint, $6) as r',
      [opened.versionId, rv, 'hotel', JSON.stringify(facts), '99999999', randomUUID()]);
    rv = added.rowVersion;
    itemIds.push(added.itemId);
  }
  const travellers = [{ fullName: 'Synthetic Dc Four One', type: 'adult', seq: 1 }, { fullName: 'Synthetic Dc Four Two', type: 'adult', seq: 2 }];
  rv = (await asUser<{ rowVersion: number }>(S, 'select public.deal_travellers_save($1, $2, $3::jsonb) as r', [dealId, rv, JSON.stringify(travellers)])).rowVersion;
  rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_save_draft($1, $2, $3::jsonb, $4::bigint, true) as r', [opened.versionId, rv,
    JSON.stringify({ hotelName: null, city: null, checkIn: null, checkOut: null, rooms: null, roomType: null, mealPlan: null, adults: null, children: null,
      inclusions: null, specialRequests: null, purchaseBudgetPaise: null }), SELLING])).rowVersion;
  rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_trip_save($1, $2, $3::jsonb) as r', [opened.versionId, rv,
    JSON.stringify({ destination: 'Synthetic City, Rajasthan', scope: 'domestic', start: '2026-12-10', end: '2026-12-14' })])).rowVersion;
  rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_customer_save($1, $2, $3::jsonb, $4::jsonb, $5, $6) as r', [opened.versionId, rv,
    JSON.stringify({ contactName: 'Synthetic Contact', mobile: '6000500077', email: 'e2e.dc4.contact@example.test', contactConfirmed: true, bookingFor: 'individual',
      payerDifferent: false, payerName: null }), JSON.stringify({ billingName: 'Synthetic Billing', addressLine1: '1 Synthetic Road', addressLine2: null,
      city: 'Jodhpur', stateCode: '08', postalCode: '342001', gstin: null }), 0, randomUUID()])).rowVersion;
  for (const itemId of itemIds) {
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.service_item_travellers_save($1, $2, $3, $4::integer[]) as r',
      [itemId, opened.versionId, rv, [1, 2]])).rowVersion;
  }
  rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_instalments_save($1, $2, $3::jsonb) as r', [opened.versionId, rv,
    JSON.stringify([{ seq: 1, label: 'Full payment', amountPaise: SELLING, dueDate: istToday() }])])).rowVersion;
  for (const seq of [1, 2]) {
    const begun = await asUser<{ fileId: string; objectPath: string }>(S, 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7) as r',
      [dealId, seq, randomUUID(), `id-${seq}.pdf`, 'application/pdf', 2048, sha()]);
    await putObject('traveller-id-proofs', begun.objectPath);
    await asUser(S, 'select public.traveller_id_proof_finish($1, true) as r', [begun.fileId]);
  }
  const ev = await asUser<{ evidenceId: string; objectPath: string }>(S, 'select public.booking_begin_evidence($1, $2, $3, $4, $5, $6) as r',
    [opened.versionId, 'acceptance_message', 'acceptance.pdf', 'application/pdf', 2048, sha()]);
  await putObject('booking-evidence', ev.objectPath);
  await asUser(S, 'select public.booking_finish_evidence($1, true) as r', [ev.evidenceId]);
  const ready = await asUser<{ issues: string[]; contentHash: string }>(S, 'select public.booking_readiness($1) as r', [opened.versionId]);
  expect(ready.issues).toEqual([]);
  await asUser(S, 'select public.booking_confirm($1, $2) as r', [opened.versionId, ready.contentHash]);
  return opened.versionId;
}

/** Purchase prepares one hotel task up to the booking request (claim, quote, cost). */
async function purchasePrepares(task: string, supplierId: string, hotelName: string) {
  await asUser(USERS.purchase.id, 'select public.purchase_task_claim($1) as r', [task]);
  const { quoteId } = await asUser<{ quoteId: string }>(USERS.purchase.id, 'select public.purchase_quote_add($1, $2, $3::jsonb) as r', [task, randomUUID(),
    JSON.stringify({ supplierId, hotelName, roomType: null, mealPlan: null, quotedCostPaise: '10000000', holdUntil: null, cancellationTerms: null })]);
  await asUser(USERS.purchase.id, 'select public.purchase_cost_propose($1, $2, $3, $4::bigint, $5::date, $6, $7) as r', [task, quoteId, 0, '10000000', null, null,
    randomUUID()]);
}

const sendBookingRequest = (task: string) => asUser(USERS.purchase.id, 'select public.purchase_booking_request_send($1, $2, $3, $4::text[], $5, $6, $7) as r',
  [task, 1, 'desk@example.test', [], `Booking request · ${REF}`, 'Synthetic body.', randomUUID()]);

test.beforeAll(async () => {
  switchesBefore = (await q<{ service_items_enabled: boolean }>('select service_items_enabled from public.workflow_settings where id'))[0];
  const switches = await q<{ pkg: boolean }>('select package_single_approval as pkg from public.workflow_settings where id');
  expect(switches[0]?.pkg, 'package_single_approval must be On for this journey (the CI seed turns it On)').toBe(true);
  secrets = await prepareUsers();
  await asUser('a0000000-0000-4000-8000-000000000007', 'select public.admin_set_notices_enabled($1, $2) as r',
    [true, 'Synthetic: declutter package approval real journey (local stack)']);
});

// Leave the stack as found: later journeys (accounts.real) use the legacy hotel flow.
test.afterAll(async () => {
  if (switchesBefore) await q('update public.workflow_settings set service_items_enabled = $1 where id', [switchesBefore.service_items_enabled]);
  await asUser('a0000000-0000-4000-8000-000000000007', 'select public.admin_set_notices_enabled($1, $2) as r',
    [false, 'Synthetic: declutter package approval real journey finished (local stack)']).catch(() => undefined);
});

test('Sales submits a two-hotel package, Accounts approves it once, Purchase confirms every hotel', async ({ browser }) => {
  test.setTimeout(600_000);
  const dealId = await freshDeal(REF);
  const versionId = await test.step('Sales submits the package (synthetic fixture step)', () => salesSubmitsPackage(dealId));
  const tasks = (await q<{ id: string }>(
    `select id from public.fulfilment_tasks where deal_id = $1 and department = 'purchase' and service_purpose = 'hotel' order by id`, [dealId])).map((t) => t.id);
  expect(tasks, 'one Purchase task per hotel').toHaveLength(2);

  const entity = (await q<{ id: string }>(`select id from public.legal_entities where code = 'HOLIDAY_CHACHA'`))[0]!.id;
  const supplierId = await test.step('Purchase sets up a supplier (synthetic fixture step); bank details are not kept while payments are tracked only', async () => {
    const { supplierId } = await asUser<{ supplierId: string }>(USERS.purchase.id, 'select public.supplier_create($1, $2::jsonb) as r', [entity, JSON.stringify({
      name: `E2E Dc4 Stays ${stamp}`, serviceTypes: ['hotel'], city: 'Synthetic City', contactName: null, contactPhone: null, contactEmail: 'desk@example.test',
      paymentTerms: null })]);
    // Declutter DC3 (migration 20261214000330): with payments_tracking On the old bank-details commands refuse feature_off.
    await expect(asUser(USERS.purchase.id, 'select public.supplier_add_beneficiary($1, $2, $3::jsonb) as r', [supplierId, randomUUID(),
      JSON.stringify({ accountHolder: 'Synthetic Stays', bankName: 'Synthetic Bank', ifsc: 'SYNB0000001', accountNumber: '000011113399' })]))
      .rejects.toThrow(/^feature_off$/);
    return supplierId;
  });

  await test.step('before the approval: no booking request for either hotel; Sales cannot approve its own package', async () => {
    for (const [i, task] of tasks.entries()) {
      await purchasePrepares(task, supplierId, HOTELS[i]!.hotelName);
      await expect(sendBookingRequest(task)).rejects.toThrow(/^go_ahead_missing$/);
    }
    const review = (await q<{ row_version: number }>('select row_version from public.accounts_booking_reviews where booking_version_id = $1', [versionId]))[0];
    await expect(asUser(USERS.sales.id, 'select public.accounts_review_approve($1, $2, $3) as r', [versionId, review?.row_version ?? 0, randomUUID()]))
      .rejects.toThrow(/^not_authorized$/);
    expect(await q(`select 1 from public.purchase_go_ahead_requests where deal_id = $1`, [dealId])).toEqual([]);
  });

  await test.step('one Accounts person approves the package once in the browser; the billing is checked by the same click', async () => {
    const acc = await session(browser, 'accA');
    await acc.page.goto('/app/accounts');
    await expect(acc.page.getByRole('heading', { level: 1, name: 'Packages to approve' })).toBeVisible();
    const row = acc.page.getByRole('row').filter({ hasText: REF });
    await expect(row.locator('td[data-label="Hotels"]')).toHaveText('2');
    await expect(row).toContainText('Waiting for approval');
    await expect(row).toContainText('Billing not checked yet');
    await row.getByRole('link', { name: `Open package ${REF}` }).click();
    await expect(acc.page).toHaveURL(new RegExp(`/app/accounts/deals/${dealId}\\?tab=package`));
    const pkg = acc.page.getByRole('region', { name: 'Package', exact: true });
    const billing = acc.page.getByRole('region', { name: 'Billing details', exact: true });
    await expect(billing).toContainText('Billing not checked yet');
    await expect(pkg).toContainText('1. Hotel');
    await expect(pkg).toContainText('2. Hotel');
    await pkg.getByRole('button', { name: 'Approve package' }).click();
    const dialog = acc.page.getByRole('dialog');
    await expect(dialog).toContainText('Covers every hotel in the package. Marks the billing details as checked.');
    await dialog.getByRole('form', { name: 'Approve package' }).getByRole('button', { name: 'Yes, approve package' }).click();
    await expect(pkg).toContainText('Approved. Purchase has the go-ahead for every hotel in it.', { timeout: 30_000 });
    await expect(billing).toContainText('Billing checked');
    // No second approval: the button is gone.
    await expect(pkg.getByRole('button', { name: 'Approve package' })).toHaveCount(0);
    await acc.ctx.close();

    const [audit] = await q<{ hotels: number; billing: string }>(
      `select jsonb_array_length(details -> 'hotelTaskIds') as hotels, details ->> 'billingCheckedByApproval' as billing
       from public.audit_events where action = 'finance.review_approved' and target_id = $1 order by occurred_at desc limit 1`, [versionId]);
    expect(audit).toEqual({ hotels: 2, billing: 'true' });
    expect(await q('select status, verified_by from public.customer_billing_profiles where deal_id = $1', [dealId]))
      .toEqual([{ status: 'verified', verified_by: USERS.accA.id }]);
  });

  await test.step('Purchase is told it may book both hotels (no amount) and confirms every hotel without a go-ahead request', async () => {
    const pur = await session(browser, 'purchase');
    // The bell's name always starts with "Notices:" and carries the counts (src/views/notices/bell.tsx);
    // only one of its two placements is displayed at a time.
    await pur.page.getByRole('button', { name: /^Notices:/ }).click();
    const panel = pur.page.getByRole('dialog', { name: 'Notices' });
    await expect(panel).toBeVisible();
    // Normal notices of one Deal close together collapse into "{n} updates on {BX}" (contract 9.4):
    // the two hotel notices (and the task notices) of this Deal may sit in that line, so open it first.
    const group = panel.locator('summary', { hasText: `updates on ${REF}` });
    if (await group.count()) await group.first().click();
    await expect(panel.getByText('Package approved. You may book all 2 hotels.').first()).toBeVisible();
    for (const task of tasks) {
      expect((await q<{ s: string }>('select authz.purchase_go_ahead_state($1) as s', [task]))[0]!.s).toBe('approved');
      await sendBookingRequest(task);
      const proof = await asUser<{ evidenceId: string; objectPath: string }>(USERS.purchase.id, 'select public.purchase_evidence_begin($1, $2, $3, $4, $5, $6) as r',
        [task, 'supplier_confirmation', 'supplier.pdf', 'application/pdf', 2048, sha()]);
      await putObject('purchase-evidence', proof.objectPath);
      await asUser(USERS.purchase.id, 'select public.purchase_evidence_finish($1, true) as r', [proof.evidenceId]);
      await asUser(USERS.purchase.id, 'select public.purchase_supplier_confirm($1, $2, $3) as r', [task, 1, `SYN-CONF-${stamp}-${task.slice(0, 4)}`]);
    }
    expect(await q(`select 1 from public.purchase_go_ahead_requests where deal_id = $1`, [dealId]), 'no separate go-ahead request').toEqual([]);
    expect((await q<{ c: boolean }>('select authz.deal_committed($1) as c', [dealId]))[0]!.c, 'the Deal is committed').toBe(true);
    // Money fence: Purchase pages never carry the selling price.
    await pur.page.goto('/app/purchase');
    await pur.page.goto(`/app/deals/${dealId}`).catch(() => undefined);
    expect(pur.bodies.join('\n')).not.toContain(SELLING);
    await pur.ctx.close();
  });
});
