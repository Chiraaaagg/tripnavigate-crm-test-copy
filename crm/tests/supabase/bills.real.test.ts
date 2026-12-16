import type { SupabaseClient } from '@supabase/supabase-js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isRealStackRequired } from '@/lib/config';
import { FIXTURE_EMAILS, FIXTURE_USERS } from '../helpers/db';
import { createRealStack, resolveRealStackEnv, type SignedIn } from '../helpers/real-stack';

/**
 * Bills per service against the REAL local Supabase stack (PostgREST + GoTrue
 * + Postgres + Storage), issues batch 6 (contract-batch6-billing.md section
 * 13.2; migrations 20261221000500..0750), through the Data API RPCs the app
 * calls, with real sessions:
 *   * the bill tables and deal_completions are refused through the Data API
 *     for every role;
 *   * Sales prices a booking form draft service by service with a discount
 *     (model 2), confirms it; "Deal completed" reads false with the open
 *     service counted; Purchase never gets the flights choice nor a bill read,
 *     and its deal_completion answer carries no money;
 *   * Accounts approves, drafts and releases the hotel bill: the bill total is
 *     the hotel's selling line less its discount, the Deal bill summary shows
 *     the discount to Accounts and nothing to Purchase.
 *
 * Setup (local owner connection only): the switches service_items_enabled and
 * service_prices On for the run, documents On and the Deal's branch in the
 * bill pilot list, all restored afterwards; one synthetic Deal (SYN-BL-*)
 * owned by Synthetic Sales Delhi A, removed with its rows and storage objects
 * afterwards. audit_events stay.
 *
 * Runs only when the real-stack configuration and TEST_DATABASE_URL are
 * present; FAILS (never skips) when REQUIRE_REAL_STACK=1 and anything is missing.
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
  if (!LOCAL_HOSTS.has(new URL(url).hostname)) throw new Error('bills real-stack setup runs only against a local database');
  return url;
}
const dbUrl = env ? databaseUrl() : null;
const enabled = env !== null && dbUrl !== null;

/** Unmistakable synthetic amounts: hotel ₹77,777.00, discount ₹7,777.01, bill ₹69,999.99. */
const HOTEL_SALE = '7777700';
const DISCOUNT = '777701';
const NET = '6999999';
const MONEY = /7777700|777701|6999999|costPaise|markupPaise|sellingPaise|lineTotalPaise|sellingTotalPaise|discountPaise|discounts|totalPaise/;
const TRIP = { destination: 'Synthetic City', scope: 'domestic', start: '2026-12-10', end: '2026-12-12', paxTotal: 2, children: 0, infants: 0 };
const HOTEL = { hotelName: 'Synthetic Hotel (bills CI fixture)', city: 'Synthetic City', checkIn: '2026-12-10', checkOut: '2026-12-12', rooms: 1, adults: 2 };
const TRAVELLERS = [{ fullName: 'Synthetic Traveller One', type: 'adult', seq: 1 }, { fullName: 'Synthetic Traveller Two', type: 'adult', seq: 2 }];
const BILLING = { billingName: 'Synthetic Billing', addressLine1: '1 Synthetic Road', addressLine2: null, city: 'Jodhpur', stateCode: '08',
  postalCode: '342001', gstin: null };
const TABLES = ['deal_bill_groups', 'bill_group_members', 'bill_version_options', 'customer_document_group_counters',
  'customer_document_cost_checks', 'bill_flight_batch_splits', 'customer_document_official_refs', 'bill_pilot_official_extras', 'deal_completions'];

const runTag = Math.random().toString(36).slice(2, 8).toUpperCase();
const dealIds: string[] = [];
const storage: Record<string, string[]> = { 'booking-evidence': [], 'traveller-id-proofs': [] };
let saved: { items: boolean; prices: boolean; docs: boolean; pilot: string[] } | null = null;

async function ownerQuery<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: dbUrl! });
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

async function ownerTransaction(fn: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: dbUrl! });
  await client.connect();
  try {
    await client.query('begin');
    await fn(client);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

async function rpc<T>(client: SupabaseClient, fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await client.rpc(fn, args);
  if (error) throw Object.assign(new Error(error.message), { code: error.code, hint: error.hint });
  return data as T;
}

const bytes = (n: number, magic: number[]) => {
  const b = new Uint8Array(n).fill(42);
  b.set(magic);
  return b;
};
async function upload(bucket: string, objectPath: string, body: Uint8Array<ArrayBuffer>, contentType: string): Promise<void> {
  const result = await stack!.admin().storage.from(bucket).upload(objectPath, new Blob([body], { type: contentType }), { contentType, upsert: false });
  if (result.error) throw result.error;
  storage[bucket]!.push(objectPath);
}

let owner: SignedIn;
let purchase: SignedIn;
let accounts: SignedIn;

beforeAll(async () => {
  if (!enabled) return;
  const [w] = await ownerQuery<{ items: boolean; prices: boolean }>(
    'select service_items_enabled as items, service_prices as prices from public.workflow_settings where id');
  // The seed has no accounts_settings row for the company until a switch is first saved: make the default row
  // (every switch Off, no pilot branch) so the saved values below can be read and restored. Every update moves
  // row_version on by one (authz.accounts_settings_guard: "accounts settings identity is immutable" otherwise).
  await ownerTransaction(async (c) => {
    await c.query(`select set_config('tripnavigate.change_reason', 'bills.real.test.ts: default settings row', true)`);
    await c.query(`insert into public.accounts_settings (legal_entity_id)
                   select e.id from public.legal_entities e where e.code = 'HOLIDAY_CHACHA'
                   on conflict (legal_entity_id) do nothing`);
  });
  const [a] = await ownerQuery<{ docs: boolean; pilot: string[] }>(
    `select s.customer_documents_enabled as docs, s.bill_pilot_branch_ids::text[] as pilot
     from public.accounts_settings s join public.legal_entities e on e.id = s.legal_entity_id where e.code = 'HOLIDAY_CHACHA'`);
  saved = { items: w!.items, prices: w!.prices, docs: a!.docs, pilot: a!.pilot };
  await ownerTransaction(async (c) => {
    await c.query(`select set_config('tripnavigate.change_reason', 'bills.real.test.ts: switches on for the run', true)`);
    await c.query('update public.workflow_settings set service_items_enabled = true, service_prices = true where id');
    await c.query(
      `update public.accounts_settings s set customer_documents_enabled = true, row_version = s.row_version + 1,
         bill_pilot_branch_ids = (select array_agg(b.id) from public.branches b where b.legal_entity_id = s.legal_entity_id and b.code = 'DEL')
       from public.legal_entities e where e.id = s.legal_entity_id and e.code = 'HOLIDAY_CHACHA'`);
  });
  owner = await stack!.signInAal2(FIXTURE_EMAILS.salesDelhiA, FIXTURE_USERS.salesDelhiA);
  purchase = await stack!.signInAal2(FIXTURE_EMAILS.purchaseJodhpur, FIXTURE_USERS.purchaseJodhpur);
  accounts = await stack!.signInAal2(FIXTURE_EMAILS.accountsJodhpur, FIXTURE_USERS.accountsJodhpur);
});

afterAll(async () => {
  let firstError: unknown = null;
  const step = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (error) {
      firstError ??= error;
    }
  };
  try {
    if (enabled) {
      for (const [bucket, paths] of Object.entries(storage)) {
        if (paths.length > 0) await step(() => stack!.admin().storage.from(bucket).remove(paths));
      }
    }
    if (enabled && dealIds.length > 0) {
      // Local disposable database only: replica mode suspends guard and foreign-key triggers for this transaction.
      await step(() => ownerTransaction(async (client) => {
        await client.query('set local session_replication_role = replica');
        const versions = 'select id from public.booking_versions where deal_id = any($1::uuid[])';
        const tasks = 'select id from public.fulfilment_tasks where deal_id = any($1::uuid[])';
        const items = 'select id from public.service_items where deal_id = any($1::uuid[])';
        const docs = 'select id from public.customer_documents where deal_id = any($1::uuid[])';
        const statements = [
          `delete from public.outbox_events where aggregate_id in (${versions} union ${tasks} union ${docs})`,
          `delete from public.customer_document_render_jobs where document_id in (${docs})`,
          `delete from public.customer_document_cost_checks where document_id in (${docs})`,
          'delete from public.customer_document_group_counters where deal_id = any($1::uuid[])',
          'delete from public.customer_documents where deal_id = any($1::uuid[])',
          'delete from public.cdoc_auto_pending where deal_id = any($1::uuid[])',
          'delete from public.deal_completions where deal_id = any($1::uuid[])',
          'delete from public.bill_group_members where deal_id = any($1::uuid[])',
          'delete from public.bill_version_options where deal_id = any($1::uuid[])',
          'delete from public.deal_bill_groups where deal_id = any($1::uuid[])',
          `delete from public.accounts_booking_reviews where booking_version_id in (${versions})`,
          'delete from public.fulfilment_tasks where deal_id = any($1::uuid[])',
          'delete from public.booking_version_service_discounts where deal_id = any($1::uuid[])',
          'delete from public.booking_version_service_prices where deal_id = any($1::uuid[])',
          `delete from public.service_item_cost_estimates where service_item_id in (${items})`,
          `delete from public.service_item_travellers where service_item_id in (${items})`,
          'delete from public.booking_version_contacts where deal_id = any($1::uuid[])',
          'delete from public.booking_version_instalments where deal_id = any($1::uuid[])',
          'delete from public.traveller_id_proofs where deal_id = any($1::uuid[])',
          'delete from public.customer_billing_profiles where deal_id = any($1::uuid[])',
          'delete from public.finance_deal_heads where deal_id = any($1::uuid[])',
          `delete from public.service_item_facts where service_item_id in (${items})`,
          'delete from public.service_items where deal_id = any($1::uuid[])',
          `delete from public.booking_version_travellers where booking_version_id in (${versions})`,
          'delete from public.deal_travellers where deal_id = any($1::uuid[])',
          'delete from public.booking_evidence where deal_id = any($1::uuid[])',
          `delete from public.booking_version_commercials where version_id in (${versions})`,
          'delete from public.booking_versions where deal_id = any($1::uuid[])',
          'delete from public.deal_assignments where deal_id = any($1::uuid[])',
          'delete from public.deals where id = any($1::uuid[])',
        ];
        for (const sql of statements) await client.query(sql, [dealIds]);
      }));
    }
    if (enabled && saved) {
      const s = saved;
      await step(() => ownerTransaction(async (c) => {
        await c.query(`select set_config('tripnavigate.change_reason', 'bills.real.test.ts: restore the switches after the run', true)`);
        await c.query('update public.workflow_settings set service_items_enabled = $1, service_prices = $2 where id', [s.items, s.prices]);
        await c.query(
          `update public.accounts_settings s set customer_documents_enabled = $1, bill_pilot_branch_ids = $2::uuid[],
             row_version = s.row_version + 1
           from public.legal_entities e where e.id = s.legal_entity_id and e.code = 'HOLIDAY_CHACHA'`, [s.docs, s.pilot]);
      }));
    }
  } finally {
    await step(async () => stack?.cleanup());
  }
  if (firstError) throw firstError;
});

describe.skipIf(!enabled)('bills per service against the real stack', () => {
  let dealId = '';
  let versionId = '';
  let hotelId = '';

  it('the bill tables and deal_completions are refused through the Data API for every role', async () => {
    for (const signed of [owner, purchase, accounts]) {
      for (const table of TABLES) {
        const { error } = await signed.client.from(table).select('*').limit(1);
        expect(error, table).toMatchObject({ code: '42501' });
      }
    }
    for (const table of TABLES) {
      const { error } = await stack!.anon().from(table).select('*').limit(1);
      expect(error, `anon ${table}`).not.toBeNull();
    }
  });

  it('Sales prices a booking service by service with a discount and confirms it; the Deal is not completed yet', async () => {
    const [deal] = await ownerQuery<{ id: string }>(
      `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id, is_synthetic)
       select b.legal_entity_id, b.id, $1, 'Synthetic bills CI deal', $2, true
       from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
       where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL'
       returning id`, [`SYN-BL-${runTag}`, FIXTURE_USERS.salesDelhiA]);
    dealId = deal!.id;
    dealIds.push(dealId);

    const s = await rpc<{ versionId: string; rowVersion: number; formRules: number }>(owner.client, 'booking_form_start', { p_deal_id: dealId });
    versionId = s.versionId;
    let rv = (await rpc<{ rowVersion: number }>(owner.client, 'deal_travellers_save',
      { p_deal_id: dealId, p_expected_row_version: s.rowVersion, p_travellers: TRAVELLERS })).rowVersion;
    const hotel = await rpc<{ itemId: string; rowVersion: number }>(owner.client, 'booking_service_save', {
      p_version_id: versionId, p_expected_row_version: rv, p_item_id: null, p_service_type: 'hotel', p_facts: HOTEL,
      p_purchase_budget_paise: null, p_estimate: { kind: 'hotel', roomRatePaise: '450000', extraBedRatePaise: null, noBedRatePaise: null },
      p_participants: [1, 2], p_request_id: crypto.randomUUID() });
    hotelId = hotel.itemId;
    rv = hotel.rowVersion;
    rv = (await rpc<{ rowVersion: number }>(owner.client, 'booking_trip_save', { p_version_id: versionId, p_expected_row_version: rv, p_fields: TRIP })).rowVersion;
    rv = (await rpc<{ rowVersion: number }>(owner.client, 'booking_customer_save', {
      p_version_id: versionId, p_expected_row_version: rv,
      p_contact: { contactName: 'Synthetic Contact', mobile: '9876500011', email: null, contactConfirmed: true, bookingFor: 'individual',
        payerDifferent: false, payerName: null, customerType: 'individual', market: 'india' },
      p_billing: { ...BILLING, billToType: 'personal', phone: '9876500011', email: null },
      p_billing_expected_row_version: 0, p_request_id: crypto.randomUUID() })).rowVersion;
    rv = (await rpc<{ rowVersion: number }>(owner.client, 'booking_service_prices_save', {
      p_version_id: versionId, p_expected_row_version: rv,
      p_lines: [{ itemId: hotelId, basis: 'service', costPaise: null, markupPaise: HOTEL_SALE }],
      p_discounts: [{ itemId: hotelId, amountPaise: DISCOUNT }], p_request_id: crypto.randomUUID() })).rowVersion;
    rv = (await rpc<{ rowVersion: number }>(owner.client, 'booking_instalments_save', { p_version_id: versionId, p_expected_row_version: rv,
      p_instalments: [{ seq: 1, label: 'Full payment', amountPaise: NET, dueDate: '2026-11-01' }] })).rowVersion;
    void rv;
    for (const t of TRAVELLERS) {
      const proof = await rpc<{ fileId: string; objectPath: string }>(owner.client, 'traveller_id_proof_begin', {
        p_deal_id: dealId, p_seq: t.seq, p_request_id: crypto.randomUUID(), p_consent: true, p_file_name: `synthetic-id-${t.seq}.jpg`,
        p_mime: 'image/jpeg', p_size_bytes: 1024, p_sha256: 'd'.repeat(64) });
      await upload('traveller-id-proofs', proof.objectPath, bytes(1024, [0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg');
      await rpc(owner.client, 'traveller_id_proof_finish', { p_file_id: proof.fileId, p_ok: true });
    }
    const ev = await rpc<{ evidenceId: string; objectPath: string }>(owner.client, 'booking_begin_evidence', {
      p_version_id: versionId, p_kind: 'acceptance_message', p_file_name: 'acceptance.pdf', p_mime: 'application/pdf', p_size_bytes: 1024,
      p_sha256: 'e'.repeat(64) });
    await upload('booking-evidence', ev.objectPath, bytes(1024, [0x25, 0x50, 0x44, 0x46]), 'application/pdf');
    await rpc(owner.client, 'booking_finish_evidence', { p_evidence_id: ev.evidenceId, p_ok: true });

    // The flights tick read: model 2, no flights; Purchase gets nothing.
    expect(await rpc(owner.client, 'bill_flights_choice', { p_deal_id: dealId })).toMatchObject({ model: 2, flightCount: 0, flightsSeparate: false });
    expect(await rpc(purchase.client, 'bill_flights_choice', { p_deal_id: dealId })).toBeNull();

    const ready = await rpc<{ issues: string[]; contentHash: string }>(owner.client, 'booking_readiness', { p_version_id: versionId });
    expect(ready.issues).toEqual([]);
    await rpc(owner.client, 'booking_confirm', { p_version_id: versionId, p_expected_content_hash: ready.contentHash });

    expect(await rpc(owner.client, 'deal_completion', { p_deal_id: dealId })).toEqual({ completed: false, completedAt: null, openServices: 1 });
    const desk = await purchase.client.rpc('deal_completion', { p_deal_id: dealId });
    expect(JSON.stringify(desk.data ?? null)).not.toMatch(MONEY);
    const anon = await stack!.anon().rpc('deal_completion', { p_deal_id: dealId });
    expect(anon.data ?? null).toBeNull();
  });

  it('Accounts approves and releases the hotel bill: the total is the selling line less the discount; Purchase reads no bill', async () => {
    const [billing] = await ownerQuery<{ row_version: number }>('select row_version from public.customer_billing_profiles where deal_id = $1', [dealId]);
    const savedBilling = await rpc<{ rowVersion: number }>(accounts.client, 'accounts_billing_save', {
      p_deal_id: dealId, p_expected_row_version: billing?.row_version ?? 0, p_fields: BILLING, p_request_id: crypto.randomUUID() });
    await rpc(accounts.client, 'accounts_billing_verify', {
      p_deal_id: dealId, p_expected_row_version: savedBilling.rowVersion, p_request_id: crypto.randomUUID() });
    const [review] = await ownerQuery<{ row_version: number }>('select row_version from public.accounts_booking_reviews where booking_version_id = $1', [versionId]);
    await rpc(accounts.client, 'accounts_review_approve', {
      p_booking_version_id: versionId, p_expected_row_version: review?.row_version ?? 0, p_request_id: crypto.randomUUID() });

    const [group] = await ownerQuery<{ id: string; svc_code: string }>('select id, svc_code from public.deal_bill_groups where deal_id = $1', [dealId]);
    expect(group).toMatchObject({ svc_code: 'HTL' });
    const draft = await rpc<{ documentId: string; rowVersion: number; contentSha256: string }>(accounts.client, 'customer_document_draft_create', {
      p_deal_id: dealId, p_kind: 'invoice', p_source: { billGroupId: group!.id }, p_request_id: crypto.randomUUID() });
    await rpc(accounts.client, 'customer_document_release', {
      p_document_id: draft.documentId, p_expected_row_version: draft.rowVersion, p_expected_content_sha256: draft.contentSha256,
      p_request_id: crypto.randomUUID() });
    const [doc] = await ownerQuery<{ total: string; content: Record<string, unknown> }>(
      'select total_paise::text as total, content from public.customer_documents where id = $1', [draft.documentId]);
    expect(doc!.total).toBe(NET);
    expect(JSON.stringify(doc!.content)).not.toMatch(/discount/i);

    const summary = await rpc<{ billedPaise: string; bills: Array<{ totalPaise: string; discountPaise: string }> }>(accounts.client, 'deal_bill_summary',
      { p_deal_id: dealId });
    expect(summary.billedPaise).toBe(NET);
    expect(summary.bills).toEqual([expect.objectContaining({ totalPaise: NET, discountPaise: DISCOUNT })]);
    expect(await rpc(purchase.client, 'deal_bill_summary', { p_deal_id: dealId })).toBeNull();
    const list = await purchase.client.rpc('bills_by_deal', { p_filter: {}, p_after: null, p_limit: 25 });
    expect(list.data ?? null).toBeNull();
  });
});
