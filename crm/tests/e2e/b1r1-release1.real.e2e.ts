import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, type Locator, type Page, test } from '@playwright/test';
import {
  FLIGHT, HOTEL, ROUTES, USERS, type UserKey, allLiveOff, approveBooking, asUser, bookingWithTrip, configured, dayFromToday, entityId, freshDeal, prepareUsers,
  purchaseFile, q, restoreSwitches3, saveSwitches3, session, stamp, supplierConfirmedHotel, switchesOn3,
} from './acc3-real-support';

/**
 * Batch 1 release 1 (contract-release1.md 6.4) on the disposable local stack:
 * the pictured states 4 to 8, each at 1280 and 375 px (the passengers card in
 * a change and in a fix moved to tests/e2e/b1r2-release2.real.e2e.ts). Every refusal, move and
 * notice on these pages comes from the database; set-up steps are SYNTHETIC
 * FIXTURE STEPS through the commands the screens call. Synthetic names only.
 * The gallery file tests/e2e/b1r1-release1.e2e.ts covers layout and keyboard.
 */

test.skip(!configured, 'needs the real local stack (TEST_DATABASE_URL, Supabase URL and keys)');
test.setTimeout(10 * 60_000);
test.use({ actionTimeout: 30_000 });

const SHOTS = 'test-results/real-journey/b1r1';
const REASON = 'Synthetic: leave cover for two weeks';
const BRANCH_READ = 'SYNTHETIC FIXTURE: branch read scope for the release 1 journey';
const REQUEST_FIRST = 'Send the booking request for the latest final rate to the supplier first.';

let secrets: Record<UserKey, string>;
/** What the pages showed, written beside the pictures. */
const facts: Record<string, unknown> = {};

test.beforeAll(async () => {
  mkdirSync(SHOTS, { recursive: true });
  await saveSwitches3();
  secrets = await prepareUsers();
  await switchesOn3({ changes: true, serviceChanges: true });
});
test.afterEach(() => {
  // Merged with the file: a failed test starts a new worker with an empty record.
  const file = `${SHOTS}/facts.json`;
  const before = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
  writeFileSync(file, JSON.stringify({ ...before, ...facts }, null, 2));
});
test.afterAll(async () => {
  await q(`update public.access_grants set revoked_at = now(), revoked_by = $2, revocation_reason = $3 where user_id = $1 and reason = $3 and revoked_at is null`,
    [USERS.manager.id, 'a0000000-0000-4000-8000-000000000007', BRANCH_READ]);
  await allLiveOff();
  await restoreSwitches3();
});

/** The same state at both widths, scrolled to `at`; the page goes back to 1280 px. */
async function shots(page: Page, name: string, at: Locator) {
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await at.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: `${SHOTS}/${name}-${width}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

// ---------------------------------------------------------------- change requests
const crRow = async (id: string) => (await q<{ status: string; row_version: number; ref_no: string }>(
  'select status, row_version, ref_no from public.booking_change_requests where id = $1', [id]))[0]!;
const rvOf = async (versionId: string) => (await q<{ v: number }>('select row_version as v from public.booking_versions where id = $1', [versionId]))[0]!.v;
/** A change of `itemIds`, asked by the Sales owner, with its version open to fill in. */
async function openChange(dealId: string, itemIds: string[]) {
  const made = await asUser<{ changeRequestId?: string; id?: string }>(USERS.sales.id, 'select public.booking_change_request_create($1, $2::jsonb, $3) as r', [dealId,
    JSON.stringify({ kind: 'change', itemIds, changeSummary: 'Synthetic: suites instead of deluxe rooms', reason: 'Synthetic: the customer asked for suites' }), randomUUID()]);
  const id = made.changeRequestId ?? made.id!;
  const { versionId } = await asUser<{ versionId: string }>(USERS.sales.id, 'select public.booking_change_open_version($1, $2) as r', [id, randomUUID()]);
  return { id, versionId };
}

// ---------------------------------------------------------------- Purchase
/** The second hotel up to "waiting only for its supplier": rate, final rate, booking request, stored proof. */
async function readyToConfirm(taskId: string): Promise<void> {
  const P = USERS.purchase.id;
  const { supplierId } = await asUser<{ supplierId: string }>(P, 'select public.supplier_create($1, $2::jsonb) as r', [await entityId(), JSON.stringify({
    name: `E2E B1R1 Stays ${stamp}`, serviceTypes: ['hotel'], city: 'Synthetic City', contactName: null, contactPhone: null, contactEmail: 'desk@example.test',
    paymentTerms: null, supplierKind: 'direct' })]);
  await asUser(P, 'select public.purchase_task_claim($1) as r', [taskId]);
  const { quoteId } = await asUser<{ quoteId: string }>(P, 'select public.purchase_quote_add($1, $2, $3::jsonb) as r', [taskId, randomUUID(), JSON.stringify({
    supplierId, hotelName: 'Synthetic Second Hotel (e2e)', roomType: null, mealPlan: null, quotedCostPaise: '300000', holdUntil: null, cancellationTerms: null })]);
  await asUser(P, 'select public.purchase_cost_propose($1, $2, $3, $4::bigint, $5::date, $6, $7) as r', [taskId, quoteId, 0, '300000', null, null, randomUUID()]);
  await sendRequest(taskId);
  await purchaseFile(taskId, 'supplier_confirmation');
}
const sendRequest = (taskId: string) => asUser(USERS.purchase.id, 'select public.purchase_booking_request_send($1, $2, $3, $4::text[], $5, $6, $7) as r',
  [taskId, 1, 'desk@example.test', [], 'Booking request · SYN · Synthetic', 'Synthetic body.', randomUUID()]);
const taskRow = async (id: string) => (await q<{ status: string; assignee_user_id: string }>('select status, assignee_user_id from public.fulfilment_tasks where id = $1', [id]))[0]!;

/** The confirmation as Purchase uses it today: a button that opens the reference dialog. */
const confirmButton = (page: Page) => page.locator('#purchase-next-confirmation').getByRole('button', { name: 'Record supplier confirmation', exact: true });

test('4, 5 and 6. a hotel waits for an approved change, needs a new booking request after it, and a booked hotel moves with a reason', async ({ browser }) => {
  const ref = `B1R1PU-${stamp}`;
  const dealId = await freshDeal(ref);
  const stay = { checkIn: dayFromToday(30), checkOut: dayFromToday(33) };
  const firstFacts = { ...HOTEL, ...stay };
  const secondFacts = { ...HOTEL, ...stay, hotelName: 'Synthetic Second Hotel (e2e)' };
  const v = await bookingWithTrip(dealId, 30, 33, 103, { items: [['hotel', firstFacts], ['hotel', secondFacts]] });
  await approveBooking(dealId, v.versionId);
  const { taskId: first } = await supplierConfirmedHotel(dealId);
  const [other] = await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'purchase' and id <> $2`, [dealId, first]);
  const second = other!.id;
  await readyToConfirm(second);

  const { ctx, page } = await session(browser, 'purchase', secrets);
  await page.goto(ROUTES.purchaseTask(second));
  await expect(confirmButton(page)).toBeEnabled();

  // Sales changes both hotels; the Manager approves; the first hotel's supplier has not answered yet.
  const change = await openChange(dealId, v.itemIds);
  for (const [item, hotel] of [[v.itemIds[0], firstFacts], [v.itemIds[1], secondFacts]] as const) {
    await asUser(USERS.sales.id, 'select public.service_item_save($1, $2, $3, $4::jsonb, $5::bigint) as r', [item, change.versionId, await rvOf(change.versionId),
      JSON.stringify({ ...hotel, roomType: 'Synthetic Suite' }), '99999999']);
  }
  const ready = await asUser<{ issues: string[]; contentHash: string }>(USERS.sales.id, 'select public.booking_readiness($1) as r', [change.versionId]);
  expect(ready.issues).toEqual([]);
  await asUser(USERS.sales.id, 'select public.booking_change_submit($1, $2, $3::uuid[], $4) as r', [change.id, ready.contentHash, v.itemIds, randomUUID()]);
  await asUser(USERS.manager.id, 'select public.booking_change_request_decide($1, $2, $3, $4, $5) as r', [change.id, 'approve', null, (await crRow(change.id)).row_version, randomUUID()]);
  const cr = await crRow(change.id);
  expect(cr.status).toBe('approved');

  // The page opened before the approval: the database refuses, and the page says why.
  await confirmButton(page).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Supplier confirmation reference').fill('SYN-CONF-SECOND');
  await dialog.locator('button[type="submit"]').click();
  const refused = page.getByText('A change to this booking is approved and not finished yet. Confirm this service after the change is applied or withdrawn. Nothing was confirmed.');
  const waiting = page.getByText(`Change ${cr.ref_no} to this booking is approved and not finished yet. Confirm this service after the change is applied or withdrawn.`);
  await expect(refused.or(waiting).first()).toBeVisible();
  facts['5 open page, confirm pressed'] = { refusalShown: await refused.count(), waitingLineShown: await waiting.count() };
  await shots(page, '5-change-waiting-a-open-page-refused', refused.or(waiting).first());
  expect((await taskRow(second)).status).toBe('in_progress');

  // 5. The waiting line.
  await page.goto(ROUTES.purchaseTask(second));
  await expect(waiting).toBeVisible();
  await expect(page.locator('#supplier-ref')).toHaveCount(0);
  await shots(page, '5-change-waiting-b-line', waiting);

  // The first hotel's supplier agrees; the change is applied.
  const [recon] = await q<{ id: string; row_version: number; task_id: string }>('select id, row_version, task_id from public.task_reconfirmations where change_request_id = $1', [change.id]);
  expect(recon!.task_id).toBe(first);
  const proof = await purchaseFile(first, 'supplier_confirmation');
  await asUser(USERS.purchase.id, 'select public.task_reconfirm_record($1, $2, $3::jsonb, $4) as r', [recon!.id, recon!.row_version, JSON.stringify({
    newRatePaise: '300000', supplierFeePaise: '0', newReference: `SYN-RECONF-${stamp}`, evidenceId: proof, note: null }), randomUUID()]);
  expect((await crRow(change.id)).status).toBe('applied');

  // 6. The second hotel needs a new booking request first.
  await page.goto(ROUTES.purchaseTask(second));
  const needed = page.locator('main').getByText(REQUEST_FIRST).first();
  await expect(needed).toBeVisible();
  await expect(page.locator('#supplier-ref')).toHaveCount(0);
  await expect(page.locator('#purchase-next-booking-request').getByRole('button', { name: 'Send booking request again' })).toBeVisible();
  await shots(page, '6-after-change-a-request-needed', needed);
  await shots(page, '6-after-change-b-header', page.getByRole('heading', { level: 1 }));
  // Once it is recorded, the confirmation is offered again.
  await sendRequest(second);
  await page.goto(ROUTES.purchaseTask(second));
  await expect(confirmButton(page)).toBeEnabled();
  await expect(page.getByText(REQUEST_FIRST)).toHaveCount(0);
  await shots(page, '6-after-change-c-request-recorded', confirmButton(page));
  await ctx.close();

  // 4. The branch Manager moves the booked hotel. SYNTHETIC FIXTURE STEP: the read access to the branch's Deals that a
  // Manager needs to open a Purchase task (as in supabase/fixtures/synthetic_fixtures.sql).
  await q(`insert into public.access_grants (user_id, permission_code, legal_entity_id, branch_id, reason, granted_by, starts_at)
    select $1, 'deal.read', d.legal_entity_id, d.branch_id, $3, $4, now() - interval '1 hour' from public.deals d where d.id = $2`,
    [USERS.manager.id, dealId, BRANCH_READ, 'a0000000-0000-4000-8000-000000000007']);
  expect(await taskRow(first)).toMatchObject({ status: 'supplier_confirmed', assignee_user_id: USERS.purchase.id });
  const mgr = await session(browser, 'manager', secrets);
  await mgr.page.goto(ROUTES.purchaseTask(first));
  const form = mgr.page.getByRole('form', { name: 'Move this booked work' });
  await expect(form).toBeVisible();
  await shots(mgr.page, '4-move-a-empty', form);
  const [colleague] = await q<{ id: string; name: string }>('select user_id as id, display_name as name from public.staff_profiles where user_id = $1', ['a0000000-0000-4000-8000-000000000003']);
  await form.getByLabel('Move to').selectOption(colleague!.id);
  await form.getByLabel('Why are you moving this work?').fill('Too short');
  await form.getByRole('button', { name: 'Move this booked work' }).click();
  await expect(form.getByRole('alert')).toHaveText('Write a reason of 10 to 300 characters.');
  await shots(mgr.page, '4-move-b-short-reason', form);
  expect((await taskRow(first)).assignee_user_id).toBe(USERS.purchase.id);
  await form.getByLabel('Why are you moving this work?').fill(REASON);
  await form.getByRole('button', { name: 'Move this booked work' }).click();
  await expect(mgr.page.getByText('Work moved.')).toBeVisible();
  await expect(mgr.page.getByText(`Currently with ${colleague!.name}.`)).toBeVisible();
  await shots(mgr.page, '4-move-c-moved', mgr.page.getByText('Work moved.'));
  expect(await taskRow(first)).toEqual({ status: 'supplier_confirmed', assignee_user_id: colleague!.id });
  expect((await q<{ n: number }>(`select count(*)::int as n from public.staff_notices where kind = 'task_assigned' and task_id = $1 and recipient_user_id = $2`,
    [first, colleague!.id]))[0]!.n).toBe(1);
  await mgr.ctx.close();
});

test('7 and 8. finished flights move with a reason, and both the new and the previous holder find their notice in the bell', async ({ browser }) => {
  const ref = `B1R1FL-${stamp}`;
  const dealId = await freshDeal(ref);
  const v = await bookingWithTrip(dealId, 30, 33, 104, { items: [['flight', { ...FLIGHT, segments: [{ ...FLIGHT.segments[0], date: dayFromToday(30) }] }]] });
  await approveBooking(dealId, v.versionId);
  const [task] = await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'flight'`, [dealId]);
  // SYNTHETIC FIXTURE STEP: the flight is taken and finished by the first Flight person.
  await q(`update public.fulfilment_tasks set status = 'in_progress', assignee_user_id = $2 where id = $1`, [task!.id, USERS.flight.id]);
  await q(`update public.fulfilment_tasks set status = 'completed', completed_by = $2, completed_at = now() where id = $1`, [task!.id, USERS.flight.id]);

  const mgr = await session(browser, 'manager', secrets);
  await mgr.page.goto(ROUTES.flightTask(dealId));
  await mgr.page.getByRole('button', { name: 'Move finished flights' }).click();
  const drawer = mgr.page.getByRole('dialog', { name: 'Move these finished flights' });
  await expect(drawer).toBeVisible();
  await mgr.page.waitForTimeout(600);
  const submit = drawer.getByRole('button', { name: 'Move the flights' });
  await shots(mgr.page, '7-flights-a-open', submit);
  await drawer.getByLabel('Move to').selectOption(USERS.flight2.id);
  await drawer.getByLabel('Reason').fill('Too short');
  await submit.click();
  await expect(drawer.getByText('Write a reason of 10 to 300 characters.')).toBeVisible();
  await shots(mgr.page, '7-flights-b-short-reason', submit);
  expect((await taskRow(task!.id)).assignee_user_id).toBe(USERS.flight.id);
  await drawer.getByLabel('Reason').fill(REASON);
  await submit.click();
  await expect.poll(async () => (await taskRow(task!.id)).assignee_user_id, { timeout: 30_000 }).toBe(USERS.flight2.id);
  expect((await taskRow(task!.id)).status).toBe('completed');
  const done = mgr.page.getByText('The flights moved to the new Flight person.').first();
  await expect(done).toBeVisible();
  await shots(mgr.page, '7-flights-c-moved', done);
  await mgr.ctx.close();

  // 8. The new holder.
  const next = await session(browser, 'flight2', secrets);
  for (const width of [1280, 375]) {
    await next.page.setViewportSize({ width, height: 900 });
    await next.page.goto('/app');
    // One bell in the sidebar and one in the top bar: the layout shows one of them.
    await next.page.locator('button[data-tour="notices-bell"]').filter({ visible: true }).click();
    await expect(next.page.getByRole('heading', { name: 'Notices' }).filter({ visible: true }).first()).toBeVisible();
    await expect(next.page.getByText(new RegExp(`${ref} flight work is now yours`)).filter({ visible: true }).first()).toBeVisible();
    await next.page.waitForTimeout(600);
    await next.page.screenshot({ path: `${SHOTS}/8-bell-new-holder-${width}.png` });
  }
  await next.ctx.close();

  // Batch 1 release 2: the previous holder is told once, with the service name.
  const before = await session(browser, 'flight', secrets);
  await before.page.goto('/app');
  await before.page.locator('button[data-tour="notices-bell"]').filter({ visible: true }).click();
  await expect(before.page.getByRole('heading', { name: 'Notices' }).filter({ visible: true }).first()).toBeVisible();
  await expect(before.page.getByText(/ was moved to another person by the Manager\.$/).filter({ visible: true }).first()).toBeVisible();
  expect((await q<{ n: number }>(`select count(*)::int as n from public.staff_notices where kind = 'task_moved_away' and task_id = $1 and recipient_user_id = $2`,
    [task!.id, USERS.flight.id]))[0]!.n).toBe(1);
  await before.ctx.close();
});
