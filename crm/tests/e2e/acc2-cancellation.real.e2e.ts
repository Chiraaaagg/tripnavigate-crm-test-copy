import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import {
  FLIGHT, USERS, type UserKey, VISA, approveBooking, asUser, configured, confirmedBooking, freshDeal, istToday, noServiceWorker, outbound, prepareUsers,
  putObject, q, restoreSwitches, saveSwitches, session, sha, stamp, switchesOn, ticketBatch, verifiedCash,
} from './acc2-real-support';

/**
 * Accounts Phase 2 test plan 12.4 journey 4 "Flight/Visa cancellation",
 * Track F, in the declutter form (build contract sections 2 and 8, owner
 * 3 December 2026): flight + visa Deal; cancellation opened → Flight urgent
 * notice → airline charges entered on the Flight task's Trip cancelled panel
 * → sent → approved by the branch Manager → tickets shown cancelled → Visa
 * blocked (fee save refused, trip_cancelled) → withdraw one application, let
 * the other finish → the Sales owner's Deal page shows "Charges approved by
 * the Manager".
 *
 * Refunds are a hidden area since the declutter (`refunds` in
 * src/app/app/hidden-areas.ts). Before the change the journey ended with an
 * Accounts person recording the airline refund on Accounts › Refunds and the
 * Accounts deal page's refund card; those screens cannot be opened now, so the
 * journey proves, with the per-entity refunds switch On for the run (the
 * hidden area wins over the switch): no Refunds menu link for Sales or
 * Accounts, Accounts › Refunds shows "Page not found" for both, and the
 * download of a real stored refund proof answers 404.
 *
 * The old refund rules stay covered by tests/db/acc2-cancellation.test.ts,
 * tests/db/acc2c-cancellations.test.ts and tests/db/acc2c-refunds.test.ts.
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

type Applicant = { applicationId: string; rowVersion: number; seq: number; removed?: boolean; documents: Array<{ documentId: string }> };

/** Declutter (contract section 2): a hidden address shows the "Page not found" screen and never sends to sign-in. */
async function expectNotFound(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
  await expect(page, path).not.toHaveURL(/\/sign-in/);
}

/** No link of the main menu leads to Accounts › Refunds (checked on a kept page, inside the staff frame). */
async function noRefundsMenuLink(page: Page, who: string) {
  const menu = page.getByRole('navigation', { name: 'Main' });
  await expect(menu, `${who}: the staff frame is shown`).toBeVisible();
  await expect(menu.locator('a[href^="/app/accounts/refunds"]'), `${who}: no Refunds menu link`).toHaveCount(0);
}

test('4. Flight and Visa cancellation: charges approved by the Manager; refund screens cannot be opened', async ({ browser }) => {
  const ref = `ACC2CX-${stamp}`;
  const dealId = await freshDeal(ref);
  const v = await confirmedBooking(dealId, [['flight', FLIGHT], ['visa', VISA]], 4);
  await approveBooking(dealId, v.versionId);
  await verifiedCash(dealId, '300000', 4, 'Synthetic Cancel Payer');
  const batchId = await ticketBatch(dealId, 4);

  // Visa: both applicants applied (company-paid fee) before the cancellation.
  const visaTask = (await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'visa'`, [dealId]))[0]!.id;
  await asUser(USERS.visa.id, 'select public.visa_task_claim($1) as r', [visaTask]);
  const ws = await asUser<{ applicants: Applicant[] }>(USERS.visa.id, 'select public.visa_workspace($1) as r', [visaTask]);
  const lines: Array<Record<string, unknown>> = [];
  for (const a of ws.applicants.filter((x) => !x.removed)) {
    await asUser(USERS.visa.id, 'select public.visa_application_set_row($1, $2, $3::jsonb, $4) as r', [a.applicationId, a.rowVersion, JSON.stringify({
      documents: a.documents.map((d) => ({ documentId: d.documentId, received: true })), appointmentDate: istToday() }), randomUUID()]);
  }
  const ready = await asUser<{ applicants: Applicant[] }>(USERS.visa.id, 'select public.visa_workspace($1) as r', [visaTask]);
  for (const a of ready.applicants.filter((x) => !x.removed)) {
    lines.push({ applicationId: a.applicationId, expectedRowVersion: a.rowVersion, reference: `SYN-REF-${a.applicationId.slice(0, 8)}`, appliedOn: istToday(),
      governmentFeePaise: '650000', serviceFeePaise: null });
  }
  await asUser(USERS.visa.id, 'select public.visa_applications_apply($1, $2::jsonb, $3) as r', [visaTask, JSON.stringify({ applicants: lines, paidBy: 'company',
    paymentMode: 'upi', receiptEvidenceId: null, remark: null }), randomUUID()]);

  // Manager opens the cancellation: Flight gets the urgent "enter the airline charges" notice.
  const opened = await asUser<{ cancellationId: string }>(USERS.manager.id, 'select public.deal_cancellation_open($1, $2, $3) as r',
    [dealId, 'Synthetic: customer cancelled the trip', randomUUID()]);
  const flightNotices = await q<{ recipient_user_id: string; priority: string }>(
    `select recipient_user_id, priority from public.staff_notices where deal_id = $1 and kind = 'flight_charges_to_enter'`, [dealId]);
  expect(flightNotices.map((n) => n.recipient_user_id)).toContain(USERS.flight.id);
  expect(flightNotices.every((n) => n.priority === 'urgent')).toBe(true);

  // Flight enters the airline charges on the Trip cancelled panel.
  const fl = await session(browser, 'flight', secrets);
  await fl.page.goto(`/app/flight/deals/${dealId}?tab=work`);
  await expect(fl.page.getByText(/Trip cancelled/i).first()).toBeVisible();
  await fl.page.getByRole('button', { name: /^Enter airline charges/ }).first().click();
  const chargeForm = fl.page.getByRole('dialog').or(fl.page.locator('form', { has: fl.page.getByLabel('What the airline keeps (₹)') })).first();
  await chargeForm.getByLabel('What the airline keeps (₹)').fill('1500');
  await chargeForm.getByLabel('Refund expected (₹)').fill('4000');
  await chargeForm.getByLabel('Note').fill('Synthetic: airline keeps the fare difference');
  await chargeForm.getByRole('button', { name: 'Save charges' }).click();
  await expect.poll(async () => (await q<{ n: number }>('select count(*)::int as n from public.flight_cancellation_charges where batch_id = $1', [batchId]))[0]!.n)
    .toBe(1);
  const c1 = (await q<{ row_version: number }>('select row_version from public.deal_cancellations where id = $1', [opened.cancellationId]))[0]!;
  await asUser(USERS.flight.id, 'select public.deal_cancellation_send($1, $2, $3) as r', [opened.cancellationId, c1.row_version, randomUUID()]);
  const c2 = (await q<{ row_version: number }>('select row_version from public.deal_cancellations where id = $1', [opened.cancellationId]))[0]!;
  await asUser(USERS.manager.id, 'select public.deal_cancellation_decide($1, $2, $3, $4, $5) as r', [opened.cancellationId, 'approve', null, c2.row_version,
    randomUUID()]);
  await fl.page.reload();
  await expect(fl.page.getByText('Tickets cancelled').first()).toBeVisible();
  await noServiceWorker(fl.page);
  await fl.ctx.close();

  // Visa: blocked after approval; withdraw one application, let the other finish.
  await expect(asUser(USERS.visa.id, 'select public.department_cost_save($1, $2, $3, $4::jsonb, $5) as r', [visaTask, null, 0, JSON.stringify({ costKind: 'other',
    amountPaise: '25000', paidBy: 'company', paymentMode: 'cash', paidOn: istToday(), applicationId: null }), randomUUID()])).rejects.toThrow(/^trip_cancelled$/);
  const vs = await session(browser, 'visa', secrets);
  await vs.page.goto(`/app/visa/${visaTask}?tab=work`);
  await expect(vs.page.getByText(/Trip cancelled/i).first()).toBeVisible();
  const apps = await q<{ id: string; row_version: number }>(`select id, row_version from public.visa_applications where task_id = $1 and submitted_at is not null
    order by created_at, id`, [visaTask]);
  expect(apps.length).toBeGreaterThanOrEqual(2);
  // First application on the screen: Decide → Withdraw the application.
  await vs.page.getByRole('button', { name: /^Decide the application of / }).first().click();
  const decide = vs.page.getByRole('dialog');
  await decide.getByRole('radio', { name: 'Withdraw the application' }).check();
  await decide.getByLabel('Reason').fill('Synthetic: trip cancelled by the customer');
  await decide.getByRole('button', { name: 'Save the choice' }).click();
  await expect.poll(async () => (await q<{ n: number }>(`select count(*)::int as n from public.visa_applications where task_id = $1
    and cancellation_choice = 'withdraw'`, [visaTask]))[0]!.n).toBe(1);
  const left = await q<{ id: string; row_version: number }>(`select id, row_version from public.visa_applications where task_id = $1 and submitted_at is not null
    and cancellation_choice is null order by created_at, id`, [visaTask]);
  apps.splice(0, apps.length, ...(await q<{ id: string; row_version: number }>(`select id, row_version from public.visa_applications where task_id = $1
    and cancellation_choice = 'withdraw'`, [visaTask])), ...left);
  await asUser(USERS.visa.id, 'select public.visa_application_cancellation_choice($1, $2, $3, $4, $5) as r', [apps[1]!.id, apps[1]!.row_version, 'finish',
    'Synthetic: decision expected in two days', randomUUID()]);
  const states = await q<{ id: string; state: string; cancellation_choice: string }>(
    'select id, state, cancellation_choice from public.visa_applications where id = any($1::uuid[])', [[apps[0]!.id, apps[1]!.id]]);
  expect(states.find((x) => x.id === apps[0]!.id)).toMatchObject({ state: 'withdrawn', cancellation_choice: 'withdraw' });
  expect(states.find((x) => x.id === apps[1]!.id)!.cancellation_choice).toBe('finish');
  await vs.page.goto(`/app/visa/${visaTask}?tab=work`);
  const visaText = (await vs.page.locator('body').innerText());
  expect(visaText, 'Visa never sees customer money').not.toMatch(/Money held|customer charge/i);
  await vs.ctx.close();

  // The branch Manager approved the charges (database row), and the Sales owner's Deal page says so on the Trip cancellation card.
  const [decided] = await q<{ status: string; decided_by: string }>('select status, decided_by from public.deal_cancellations where id = $1', [opened.cancellationId]);
  expect(decided).toEqual({ status: 'approved', decided_by: USERS.manager.id });
  const so = await session(browser, 'sales', secrets);
  await so.page.goto(`/app/deals/${dealId}?tab=services`);
  await expect(so.page.getByRole('region', { name: 'Trip cancellation' })).toContainText('Charges approved by the Manager', { timeout: 30_000 });
  await noRefundsMenuLink(so.page, 'Sales');
  await expectNotFound(so.page, '/app/accounts/refunds');
  await noServiceWorker(so.page);
  await so.ctx.close();

  // Accounts: no Refunds menu link; Accounts › Refunds cannot be opened, and a real stored airline refund proof cannot be
  // downloaded (fixture through the database commands the hidden screen used to call).
  const ev = await asUser<{ evidenceId: string; objectPath: string }>(USERS.accA.id, 'select public.refund_evidence_begin($1, $2, $3, $4, $5, $6, $7) as r',
    ['supplier_refund', opened.cancellationId, 'airline-refund.pdf', 'application/pdf', 2048, sha(), randomUUID()]);
  await putObject('finance-evidence', ev.objectPath);
  await asUser(USERS.accA.id, 'select public.refund_evidence_finish($1, $2) as r', [ev.evidenceId, true]);
  const acc = await session(browser, 'accA', secrets);
  await acc.page.goto('/app/accounts');
  await noRefundsMenuLink(acc.page, 'Accounts');
  await expectNotFound(acc.page, '/app/accounts/refunds');
  const evidence = await acc.page.request.get(`/app/accounts/refunds/evidence/${ev.evidenceId}`, { maxRedirects: 0 });
  expect(evidence.status(), 'the stored refund proof answers not found').toBe(404);
  expect(evidence.headers().location, 'no redirect to a signed file address').toBeUndefined();
  await acc.ctx.close();
});

test('5. no outbound request to any other host during the run', () => {
  expect(outbound).toEqual([]);
});
