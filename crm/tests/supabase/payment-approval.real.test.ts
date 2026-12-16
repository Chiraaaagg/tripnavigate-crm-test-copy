import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BookingFacts, BookingReadiness, ConfirmBookingResult, OpenDraftResult } from '@/modules/fulfilment/contracts';
import { isRealStackRequired } from '@/lib/config';
import { FIXTURE_EMAILS, FIXTURE_USERS, assertDatabaseUrlNotOperational, istBusinessDate } from '../helpers/db';
import { createRealStack, resolveRealStackEnv, type SignedIn } from '../helpers/real-stack';

/**
 * Payment approval (PA) against the REAL local Supabase stack (PostgREST +
 * GoTrue + Postgres + Storage), contract
 * crm-issues-2026-12-12/contract-batch3-payments.md section 10.2:
 *   - no table grant on the changed money tables for authenticated (and no
 *     write grant on workflow_settings); every new function executable by
 *     authenticated only; the new authz helpers by nobody;
 *   - proof upload: begin, Storage put, finish, then pay with the proof;
 *   - two concurrent single pays of one request: one wins, the other is
 *     already_decided;
 *   - two concurrent bulk pays with overlapping rows (sent in opposite order):
 *     no deadlock, one wins, the other is already_decided and saves nothing.
 *
 * Set-up: the three switches are turned On for the run as the local owner
 * (their earlier values are restored in afterAll); one SYN-PA-* Deal is
 * booked through the Data API; the package approval is a SYNTHETIC FIXTURE
 * owner row (as procurement.real does); Purchase (fixture Purchase Jodhpur)
 * claims, adds a run-tagged supplier with bank details (checked by the fixture
 * Manager Delhi), sets the final rate and sends the booking request; then asks
 * for four deposits, which the Manager approves; the fixture Accounts user
 * pays.
 *
 * Synthetic data only. afterAll removes this run's rows as the LOCAL table
 * owner (guards suspended in that transaction only) and the Storage objects;
 * audit_events stay. Runs only in CI against the disposable stack; skips
 * locally without the stack and fails (never skips) when REQUIRE_REAL_STACK=1
 * and anything is missing. Never targets a hosted project (local hosts only).
 */

const env = resolveRealStackEnv();
const stack = env ? createRealStack(env) : null;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function databaseUrl(): string | null {
  const url = process.env.TEST_DATABASE_URL?.trim();
  if (!url) {
    if (env && isRealStackRequired(process.env)) throw new Error('REQUIRE_REAL_STACK=1 but TEST_DATABASE_URL is missing');
    return null;
  }
  if (!LOCAL_HOSTS.has(new URL(url).hostname)) throw new Error('payment approval real-stack setup runs only against a local database');
  return url;
}
const dbUrl = env ? databaseUrl() : null;
const enabled = env !== null && dbUrl !== null;

const BUCKET = 'supplier-money';
const runTag = Math.random().toString(36).slice(2, 8).toUpperCase();
const FACTS: BookingFacts = {
  hotelName: 'Synthetic Hotel (CI fixture)',
  city: 'Synthetic City',
  checkIn: '2026-12-10',
  checkOut: '2026-12-12',
  rooms: 1,
  roomType: null,
  mealPlan: null,
  adults: 2,
  children: 0,
  inclusions: null,
  specialRequests: null,
  purchaseBudgetPaise: '3000000',
};
const SELLING = '7654321';
const dealIds: string[] = [];
const supplierIds: string[] = [];
const bookingObjects: string[] = [];
const moneyObjects: string[] = [];
let switchesBefore: { tracking: boolean; pkg: boolean; approval: boolean } | null = null;

async function ownerQuery<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: dbUrl! });
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

interface Settled<T> { data: T | null; error: PostgrestError | null }
async function settle<T>(client: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<Settled<T>> {
  const { data, error } = await client.rpc(fn, args);
  return { data: data as T | null, error };
}
async function rpc<T>(client: SupabaseClient, fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = await settle<T>(client, fn, args);
  if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code, hint: r.error.hint });
  return r.data as T;
}

let owner: SignedIn;
let purchase: SignedIn;
let manager: SignedIn;
let accounts: SignedIn;
let entityId = '';

/** The three switches, set as the local owner; the reason and the update share one connection (the settings audit row carries it). */
async function setSwitches(s: { tracking: boolean; pkg: boolean; approval: boolean }, why: string): Promise<void> {
  const client = new pg.Client({ connectionString: dbUrl! });
  await client.connect();
  try {
    await client.query(`select set_config('tripnavigate.change_reason', $1, false)`, [`payment-approval.real.test.ts: ${why}`]);
    await client.query('update public.workflow_settings set payments_tracking = $1, package_single_approval = $2, supplier_payment_approval = $3 where id',
      [s.tracking, s.pkg, s.approval]);
  } finally {
    await client.end();
  }
}

/** One SYN-PA-* Deal with a confirmed hotel booking; returns the hotel task id. */
async function bookedTask(): Promise<string> {
  const [deal] = await ownerQuery<{ id: string }>(
    `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id)
     select b.legal_entity_id, b.id, $1, 'Synthetic payment approval CI deal', $2
     from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
     where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL' returning id`,
    [`SYN-PA-${runTag}`, FIXTURE_USERS.salesDelhiA],
  );
  dealIds.push(deal!.id);
  const opened = await rpc<OpenDraftResult>(owner.client, 'booking_open_draft', { p_deal_id: deal!.id });
  await rpc(owner.client, 'booking_save_draft', {
    p_version_id: opened.versionId,
    p_expected_row_version: opened.rowVersion,
    p_facts: FACTS,
    p_selling_total_paise: SELLING,
    p_selling_total_provided: true,
  });
  const ev = await rpc<{ evidenceId: string; objectPath: string }>(owner.client, 'booking_begin_evidence', {
    p_version_id: opened.versionId,
    p_kind: 'acceptance_message',
    p_file_name: 'acceptance.pdf',
    p_mime: 'application/pdf',
    p_size_bytes: 1024,
    p_sha256: 'c'.repeat(64),
  });
  const up = await stack!.admin().storage.from('booking-evidence').upload(ev.objectPath, new Blob([new Uint8Array(1024).fill(37)], { type: 'application/pdf' }), {
    contentType: 'application/pdf',
    upsert: false,
  });
  if (up.error) throw up.error;
  bookingObjects.push(ev.objectPath);
  await rpc(owner.client, 'booking_finish_evidence', { p_evidence_id: ev.evidenceId, p_ok: true });
  const ready = await rpc<BookingReadiness>(owner.client, 'booking_readiness', { p_version_id: opened.versionId });
  const confirmed = await rpc<ConfirmBookingResult>(owner.client, 'booking_confirm', {
    p_version_id: opened.versionId,
    p_expected_content_hash: ready.contentHash,
  });
  return confirmed.taskId!;
}

/** Purchase claims, adds a supplier (bank checked by the Manager), sets the final rate and sends the booking request. */
async function readyFlowTask(taskId: string): Promise<void> {
  // SYNTHETIC FIXTURE: the package approval of the task's current version (the real command is covered in tests/db).
  await ownerQuery(
    `insert into public.accounts_booking_reviews (booking_version_id, deal_id, legal_entity_id, status, reviewed_by, reviewed_at)
     select v.id, v.deal_id, v.legal_entity_id, 'approved', $2, now()
     from public.booking_versions v where v.id = authz.task_current_version($1)
     on conflict (booking_version_id) do update set status = 'approved', reviewed_by = excluded.reviewed_by, reviewed_at = now()`,
    [taskId, FIXTURE_USERS.accountsJodhpur],
  );
  await rpc(purchase.client, 'purchase_task_claim', { p_task_id: taskId });
  const supplier = await rpc<{ supplierId: string }>(purchase.client, 'supplier_create', {
    p_entity_id: entityId,
    p_fields: { name: `Synthetic Stays PA ${runTag}`, serviceTypes: ['hotel'] },
  });
  supplierIds.push(supplier.supplierId);
  const bank = await rpc<{ revisionNo: number }>(purchase.client, 'supplier_add_beneficiary', {
    p_supplier_id: supplier.supplierId,
    p_request_id: crypto.randomUUID(),
    p_fields: { accountHolder: 'Synthetic Stays', bankName: 'Synthetic Bank', ifsc: 'SYNB0000001', accountNumber: '000011112222' },
  });
  await rpc(manager.client, 'supplier_approve_beneficiary', { p_supplier_id: supplier.supplierId, p_revision_no: bank.revisionNo });
  const quote = await rpc<{ quoteId: string }>(purchase.client, 'purchase_quote_add', {
    p_task_id: taskId,
    p_request_id: crypto.randomUUID(),
    p_fields: { supplierId: supplier.supplierId, hotelName: 'Synthetic Hotel (CI fixture)', quotedCostPaise: '2500000' },
  });
  await rpc(purchase.client, 'purchase_cost_propose', {
    p_task_id: taskId, p_quote_id: quote.quoteId, p_expected_version_no: 0, p_amount_paise: '2500000',
    p_due_date: null, p_note: null, p_request_id: crypto.randomUUID(),
  });
  await rpc(purchase.client, 'purchase_booking_request_send', {
    p_task_id: taskId,
    p_expected_cost_version_no: 1,
    p_to: 'desk@example.test',
    p_cc: [],
    p_subject: `Booking request · SYN-PA-${runTag} · Synthetic Hotel (CI fixture)`,
    p_body: 'Synthetic booking request (CI fixture).',
    p_request_id: crypto.randomUUID(),
  });
}

/** Purchase asks for a deposit; the Manager approves it. */
async function approvedRequest(taskId: string, amount: string): Promise<{ id: string; refNo: string; rowVersion: number }> {
  const asked = await rpc<{ id: string; refNo: string; route: string }>(purchase.client, 'supplier_payment_request_create', {
    p_task_id: taskId,
    p_fields: { expectedCostVersionNo: 1, part: 'deposit', amountPaise: amount, dueDate: null, note: null },
    p_request_id: crypto.randomUUID(),
  });
  expect(asked.route).toBe('manager');
  const decided = await rpc<{ status: string; rowVersion: number }>(manager.client, 'supplier_payment_decide', {
    p_payment_id: asked.id, p_decision: 'approve', p_reason: null, p_expected_row_version: 1, p_request_id: crypto.randomUUID(),
  });
  expect(decided.status).toBe('approved');
  return { id: asked.id, refNo: asked.refNo, rowVersion: decided.rowVersion };
}

const payFields = (ref: string, extra: Record<string, unknown> = {}) => ({
  paidOn: istBusinessDate(), paymentMode: 'bank_transfer', reference: ref, ...extra });

beforeAll(async () => {
  if (!enabled) return;
  await assertDatabaseUrlNotOperational(dbUrl!);
  entityId = (await ownerQuery<{ id: string }>(`select id from public.legal_entities where code = 'HOLIDAY_CHACHA'`))[0]!.id;
  const [s] = await ownerQuery<{ tracking: boolean; pkg: boolean; approval: boolean }>(
    `select payments_tracking as tracking, package_single_approval as pkg, supplier_payment_approval as approval
     from public.workflow_settings where id`,
  );
  switchesBefore = s!;
  await setSwitches({ tracking: true, pkg: true, approval: true }, 'switches on for the run');
  owner = await stack!.signInAal2(FIXTURE_EMAILS.salesDelhiA, FIXTURE_USERS.salesDelhiA);
  purchase = await stack!.signInAal2(FIXTURE_EMAILS.purchaseJodhpur, FIXTURE_USERS.purchaseJodhpur);
  manager = await stack!.signInAal2(FIXTURE_EMAILS.managerDelhi, FIXTURE_USERS.managerDelhi);
  accounts = await stack!.signInAal2(FIXTURE_EMAILS.accountsJodhpur, FIXTURE_USERS.accountsJodhpur);
});

afterAll(async () => {
  try {
    if (enabled && bookingObjects.length > 0) await stack!.admin().storage.from('booking-evidence').remove(bookingObjects);
    if (enabled && moneyObjects.length > 0) await stack!.admin().storage.from(BUCKET).remove(moneyObjects);
    if (enabled) {
      const client = new pg.Client({ connectionString: dbUrl! });
      await client.connect();
      try {
        await client.query('begin');
        // Local test database only (checked above): suspend the append-only and state guards for this transaction.
        await client.query('set local session_replication_role = replica');
        const tasks = 'select id from public.fulfilment_tasks where deal_id = any($1::uuid[])';
        await client.query('delete from public.staff_notices where deal_id = any($1::uuid[])', [dealIds]);
        await client.query('delete from public.supplier_payments_made where deal_id = any($1::uuid[])', [dealIds]);
        await client.query(`delete from public.supplier_payment_made_evidence where task_id in (${tasks})`, [dealIds]);
        await client.query('delete from public.supplier_payment_requests where deal_id = any($1::uuid[])', [dealIds]);
        await client.query(`delete from public.purchase_go_ahead_requests where task_id in (${tasks})`, [dealIds]);
        await client.query(`delete from public.purchase_supplier_emails where task_id in (${tasks})`, [dealIds]);
        await client.query('delete from public.accounts_booking_reviews where deal_id = any($1::uuid[])', [dealIds]);
        await client.query(`delete from public.purchase_cost_approvals where task_id in (${tasks})`, [dealIds]);
        await client.query(`delete from public.purchase_cost_versions where task_id in (${tasks})`, [dealIds]);
        await client.query(`delete from public.purchase_evidence where task_id in (${tasks})`, [dealIds]);
        await client.query(`delete from public.purchase_quotes where task_id in (${tasks})`, [dealIds]);
        await client.query(
          `delete from public.outbox_events where aggregate_id in (
             select id from public.booking_versions where deal_id = any($1::uuid[])
             union select id from public.fulfilment_tasks where deal_id = any($1::uuid[]))`,
          [dealIds],
        );
        await client.query('delete from public.fulfilment_tasks where deal_id = any($1::uuid[])', [dealIds]);
        await client.query('delete from public.service_item_facts where service_item_id in (select id from public.service_items where deal_id = any($1::uuid[]))', [dealIds]);
        await client.query('delete from public.service_items where deal_id = any($1::uuid[])', [dealIds]);
        await client.query('delete from public.booking_version_travellers where booking_version_id in (select id from public.booking_versions where deal_id = any($1::uuid[]))', [dealIds]);
        await client.query('delete from public.deal_travellers where deal_id = any($1::uuid[])', [dealIds]);
        await client.query('delete from public.booking_evidence where deal_id = any($1::uuid[])', [dealIds]);
        await client.query(
          'delete from public.booking_version_commercials where version_id in (select id from public.booking_versions where deal_id = any($1::uuid[]))',
          [dealIds],
        );
        await client.query('delete from public.booking_versions where deal_id = any($1::uuid[])', [dealIds]);
        await client.query('delete from public.deal_assignments where deal_id = any($1::uuid[])', [dealIds]);
        await client.query('delete from public.deals where id = any($1::uuid[])', [dealIds]);
        await client.query('delete from public.staff_notices where subject_id in (select id from public.supplier_beneficiary_revisions where supplier_id = any($1::uuid[]))', [supplierIds]);
        await client.query('delete from public.supplier_beneficiary_revisions where supplier_id = any($1::uuid[])', [supplierIds]);
        await client.query('delete from public.suppliers where id = any($1::uuid[])', [supplierIds]);
        if (switchesBefore) {
          await client.query('update public.workflow_settings set payments_tracking = $1, package_single_approval = $2, supplier_payment_approval = $3 where id',
            [switchesBefore.tracking, switchesBefore.pkg, switchesBefore.approval]);
        }
        await client.query('commit');
      } catch (error) {
        await client.query('rollback').catch(() => undefined);
        throw error;
      } finally {
        await client.end();
      }
    }
  } finally {
    // Always remove this run's MFA factors, even if data cleanup failed.
    await stack?.cleanup();
  }
});

describe.skipIf(!enabled)('Payment approval against the real stack', () => {
  let taskId = '';

  it('privileges: no table grant on the money tables; new functions executable by authenticated only; helpers by nobody', async () => {
    for (const table of ['supplier_payment_requests', 'supplier_payments_made', 'supplier_payment_made_evidence']) {
      const [row] = await ownerQuery<{ any: boolean }>(
        `select bool_or(has_table_privilege(r, $1, p)) as any
         from unnest(array['anon', 'authenticated']) r, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p`,
        [`public.${table}`],
      );
      expect(row!.any, table).toBe(false);
    }
    const [ws] = await ownerQuery<{ any: boolean }>(
      `select bool_or(has_table_privilege('authenticated', 'public.workflow_settings', p)) as any from unnest(array['INSERT', 'UPDATE', 'DELETE']) p`,
    );
    expect(ws!.any).toBe(false);

    const PUBLIC_FNS = ['supplier_payment_request_pay', 'supplier_payment_requests_pay_bulk', 'supplier_payment_request_proof_begin',
      'supplier_payment_requests_for_task', 'supplier_payments_to_pay', 'supplier_payments_paid', 'supplier_payments_export_rows',
      'supplier_payment_counts', 'supplier_bank_card'];
    const fns = await ownerQuery<{ fn: string; auth: boolean; anon: boolean; svc: boolean; pub: boolean }>(
      `select p.oid::regprocedure::text as fn,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth,
              has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
              has_function_privilege('service_role', p.oid, 'EXECUTE') as svc,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as pub
       from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any($1::text[])`,
      [PUBLIC_FNS],
    );
    expect(fns.map((f) => f.fn.replace(/^public\.|\(.*$/g, '')).sort()).toEqual([...PUBLIC_FNS].sort());
    for (const f of fns) expect(f, f.fn).toMatchObject({ auth: true, anon: false, svc: false, pub: false });

    const helpers = await ownerQuery<{ fn: string; any: boolean }>(
      `select p.oid::regprocedure::text as fn,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') or has_function_privilege('anon', p.oid, 'EXECUTE') as any
       from pg_proc p where p.pronamespace = 'authz'::regnamespace and p.proname like 'pa\\_%'`,
    );
    expect(helpers.length).toBeGreaterThan(0);
    for (const f of helpers) expect(f.any, f.fn).toBe(false);
  });

  it('a flow task: Purchase asks, the Manager approves; Sales reads nothing of it through the tables', async () => {
    taskId = await bookedTask();
    await readyFlowTask(taskId);
    const first = await approvedRequest(taskId, '500000');
    expect(first.rowVersion).toBe(2);
    for (const table of ['supplier_payment_requests', 'supplier_payments_made']) {
      const r = await owner.client.from(table).select('id');
      expect(r.error?.code, table).toBe('42501');
      const p = await purchase.client.from(table).select('id');
      expect(p.error?.code, table).toBe('42501');
    }
  });

  it('proof: begin, Storage put, finish, then pay with the proof', async () => {
    const req = await approvedRequest(taskId, '400000');
    const ev = await rpc<{ evidenceId: string; objectPath: string }>(accounts.client, 'supplier_payment_request_proof_begin', {
      p_payment_id: req.id, p_file_name: 'proof.pdf', p_mime: 'application/pdf', p_size_bytes: 2048, p_sha256: 'e'.repeat(64),
      p_request_id: crypto.randomUUID(),
    });
    // The app uploads through the server (service role), as procurement.real does.
    const put = await stack!.admin().storage.from(BUCKET).upload(ev.objectPath, new Blob([new Uint8Array(2048).fill(41)], { type: 'application/pdf' }), {
      contentType: 'application/pdf',
      upsert: false,
    });
    if (put.error) throw put.error;
    moneyObjects.push(ev.objectPath);
    expect(await rpc<{ status: string }>(accounts.client, 'supplier_payment_made_proof_finish', { p_evidence_id: ev.evidenceId, p_ok: true }))
      .toMatchObject({ status: 'stored' });
    const paid = await rpc<{ status: string; paymentMadeId: string }>(accounts.client, 'supplier_payment_request_pay', {
      p_payment_id: req.id, p_expected_row_version: req.rowVersion, p_fields: payFields(`SYN-PA-${runTag}-P`, { proofEvidenceId: ev.evidenceId }),
      p_request_id: crypto.randomUUID(),
    });
    expect(paid.status).toBe('paid');
    const [made] = await ownerQuery<{ proof: string; amount: string }>(
      'select proof_evidence_id as proof, amount_paise::text as amount from public.supplier_payments_made where id = $1', [paid.paymentMadeId]);
    expect(made).toEqual({ proof: ev.evidenceId, amount: '400000' });
    const anonDl = await stack!.anon().storage.from(BUCKET).download(ev.objectPath);
    expect(anonDl.data).toBeNull();
    const purchaseDl = await purchase.client.storage.from(BUCKET).download(ev.objectPath);
    expect(purchaseDl.data).toBeNull();
  });

  it('two concurrent single pays of one request: one wins, the other is already_decided', async () => {
    const req = await approvedRequest(taskId, '300000');
    const [a, b] = await Promise.all([0, 1].map((i) => settle<{ status: string }>(accounts.client, 'supplier_payment_request_pay', {
      p_payment_id: req.id, p_expected_row_version: req.rowVersion, p_fields: payFields(`SYN-PA-${runTag}-S${i}`), p_request_id: crypto.randomUUID(),
    })));
    const results = [a!, b!];
    expect(results.filter((r) => r.data?.status === 'paid')).toHaveLength(1);
    const lost = results.find((r) => r.error);
    expect(lost?.error).toMatchObject({ code: '55000', message: 'already_decided' });
    const [n] = await ownerQuery<{ n: number }>(
      'select count(*)::int as n from public.supplier_payments_made where payment_request_id = $1 and voided_at is null', [req.id]);
    expect(n!.n).toBe(1);
  });

  it('two concurrent bulk pays with overlapping rows: no deadlock, one wins, the other saves nothing', async () => {
    const r1 = await approvedRequest(taskId, '200000');
    const r2 = await approvedRequest(taskId, '200000');
    const row = (r: { id: string; rowVersion: number }, tag: string) => ({ paymentId: r.id, expectedRowVersion: r.rowVersion,
      ...payFields(`SYN-PA-${runTag}-${tag}`) });
    const [a, b] = await Promise.all([
      settle<{ count: number }>(accounts.client, 'supplier_payments_requests_pay_bulk', {
        p_rows: [row(r1, 'A1'), row(r2, 'A2')], p_request_id: crypto.randomUUID() }),
      settle<{ count: number }>(accounts.client, 'supplier_payments_requests_pay_bulk', {
        p_rows: [row(r2, 'B2'), row(r1, 'B1')], p_request_id: crypto.randomUUID() }),
    ]);
    const results = [a!, b!];
    for (const r of results) expect(r.error?.code, 'no deadlock').not.toBe('40P01');
    // Both outcomes in the failure message: the first CI run (16 Dec) failed here with no detail.
    const seen = JSON.stringify(results.map((r) => r.error ? { code: r.error.code, message: r.error.message, hint: r.error.hint } : r.data));
    expect(results.filter((r) => r.data?.count === 2), seen).toHaveLength(1);
    const lost = results.find((r) => r.error);
    expect(lost?.error, seen).toMatchObject({ code: '55000', message: 'already_decided' });
    expect(lost?.error?.hint).toMatch(/^row:[12]$/);
    const made = await ownerQuery<{ reference: string }>(
      'select reference from public.supplier_payments_made where payment_request_id = any($1::uuid[]) and voided_at is null order by reference',
      [[r1.id, r2.id]]);
    expect(made).toHaveLength(2);
    const winner = results.find((r) => r.data)!;
    const prefix = winner === a ? 'A' : 'B';
    for (const m of made) expect(m.reference.endsWith(`-${prefix}1`) || m.reference.endsWith(`-${prefix}2`), m.reference).toBe(true);
  });
});
