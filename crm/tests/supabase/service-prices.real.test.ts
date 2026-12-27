import type { SupabaseClient } from '@supabase/supabase-js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isRealStackRequired } from '@/lib/config';
import { FIXTURE_EMAILS, FIXTURE_USERS } from '../helpers/db';
import { createRealStack, resolveRealStackEnv, type SignedIn } from '../helpers/real-stack';

/**
 * Price per service and the hotel voucher read against the REAL local Supabase
 * stack (PostgREST + GoTrue + Postgres), issues batch 6 implementer A
 * (contract-batch6-billing.md sections 6.2 to 6.8 and 13.5; migrations
 * 20261221000200..0250 and 20261221000300), through the Data API RPCs the app
 * calls, with real sessions:
 *   * the two price tables are refused through the Data API for every role;
 *   * Sales saves prices per service with a cost, a markup and a discount
 *     line; the read returns the card with the Deal total; a stale row
 *     version is refused PT409 version_changed; an exact retry replays;
 *   * Purchase and anon get null from the read and not_authorized from the
 *     save; the PostgREST error carries no amount;
 *   * deal_hotel_vouchers: Sales may send (canSend), Accounts reads only,
 *     Purchase gets null and the send refuses Purchase.
 *
 * Setup (local owner connection only): the switches service_items_enabled,
 * service_prices and sales_sends_voucher On for the run and restored
 * afterwards; one synthetic Deal (SYN-SP-*) owned by Synthetic Sales Delhi A,
 * removed with its rows afterwards. audit_events and finance_command_results
 * (no amounts) stay.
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
  if (!LOCAL_HOSTS.has(new URL(url).hostname)) throw new Error('service prices real-stack setup runs only against a local database');
  return url;
}
const dbUrl = env ? databaseUrl() : null;
const enabled = env !== null && dbUrl !== null;

/** Unmistakable synthetic amounts: hotel cost ₹66,666 + markup ₹11,111 = ₹77,777; discount ₹1,111; total ₹76,666. */
const COST = '6666600';
const MARKUP = '1111100';
const SELLING = '7777700';
const DISCOUNT = '111100';
const TOTAL = '7666600';
const MONEY = /6666600|1111100|7777700|111100|7666600/;
const TRIP = { destination: 'Synthetic City', scope: 'domestic', start: '2026-12-10', end: '2026-12-12', paxTotal: 2, children: 0, infants: 0 };
const HOTEL = { hotelName: 'Synthetic Hotel (prices CI fixture)', city: 'Synthetic City', checkIn: '2026-12-10', checkOut: '2026-12-12', rooms: 1, adults: 2 };
const TRAVELLERS = [{ fullName: 'Synthetic Traveller One', type: 'adult', seq: 1 }, { fullName: 'Synthetic Traveller Two', type: 'adult', seq: 2 }];
const TABLES = ['booking_version_service_prices', 'booking_version_service_discounts'];

const runTag = Math.random().toString(36).slice(2, 8).toUpperCase();
const dealIds: string[] = [];
let saved: { items: boolean; prices: boolean; voucher: boolean } | null = null;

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

type RpcError = Error & { code?: string; hint?: string; details?: string };
async function rpc<T>(client: SupabaseClient, fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await client.rpc(fn, args);
  if (error) throw Object.assign(new Error(error.message), { code: error.code, hint: error.hint, details: error.details });
  return data as T;
}
async function rpcError(client: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<RpcError> {
  try {
    await rpc(client, fn, args);
  } catch (e) {
    return e as RpcError;
  }
  throw new Error(`${fn} succeeded but a refusal was expected`);
}

let owner: SignedIn;
let purchase: SignedIn;
let accounts: SignedIn;

beforeAll(async () => {
  if (!enabled) return;
  const [w] = await ownerQuery<{ items: boolean; prices: boolean; voucher: boolean }>(
    'select service_items_enabled as items, service_prices as prices, sales_sends_voucher as voucher from public.workflow_settings where id');
  saved = { items: w!.items, prices: w!.prices, voucher: w!.voucher };
  await ownerTransaction(async (c) => {
    await c.query(`select set_config('tripnavigate.change_reason', 'service-prices.real.test.ts: switches on for the run', true)`);
    await c.query('update public.workflow_settings set service_items_enabled = true, service_prices = true, sales_sends_voucher = true where id');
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
    if (enabled && dealIds.length > 0) {
      // Local disposable database only: replica mode suspends guard and foreign-key triggers for this transaction.
      await step(() => ownerTransaction(async (client) => {
        await client.query('set local session_replication_role = replica');
        const versions = 'select id from public.booking_versions where deal_id = any($1::uuid[])';
        const items = 'select id from public.service_items where deal_id = any($1::uuid[])';
        const statements = [
          `delete from public.outbox_events where aggregate_id in (${versions})`,
          'delete from public.booking_version_service_discounts where deal_id = any($1::uuid[])',
          'delete from public.booking_version_service_prices where deal_id = any($1::uuid[])',
          `delete from public.service_item_cost_estimates where service_item_id in (${items})`,
          `delete from public.service_item_travellers where service_item_id in (${items})`,
          `delete from public.service_item_facts where service_item_id in (${items})`,
          'delete from public.service_items where deal_id = any($1::uuid[])',
          `delete from public.booking_version_travellers where booking_version_id in (${versions})`,
          'delete from public.deal_travellers where deal_id = any($1::uuid[])',
          `delete from public.booking_version_commercials where version_id in (${versions})`,
          'delete from public.finance_deal_heads where deal_id = any($1::uuid[])',
          'delete from public.booking_versions where deal_id = any($1::uuid[])',
          'delete from public.deal_assignments where deal_id = any($1::uuid[])',
          'delete from public.deals where id = any($1::uuid[])',
        ];
        for (const sql of statements) {
          await client.query('savepoint s');
          try {
            await client.query(sql, [dealIds]);
            await client.query('release savepoint s');
          } catch (error) {
            // A table that is not there on this database: skip it.
            await client.query('rollback to savepoint s');
            if (!/does not exist/.test(String((error as Error).message))) throw error;
          }
        }
      }));
    }
    if (enabled && saved) {
      const s = saved;
      await step(() => ownerTransaction(async (c) => {
        await c.query(`select set_config('tripnavigate.change_reason', 'service-prices.real.test.ts: restore the switches after the run', true)`);
        await c.query('update public.workflow_settings set service_items_enabled = $1, service_prices = $2, sales_sends_voucher = $3 where id',
          [s.items, s.prices, s.voucher]);
      }));
    }
  } finally {
    await step(async () => stack?.cleanup());
  }
  if (firstError) throw firstError;
});

describe.skipIf(!enabled)('price per service against the real stack', () => {
  let dealId = '';
  let versionId = '';
  let hotelId = '';
  let rv = 0;

  it('the price tables are refused through the Data API for every role', async () => {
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

  it('Sales saves a hotel priced with cost, markup and a discount; the read shows the card and the Deal total', async () => {
    const [deal] = await ownerQuery<{ id: string }>(
      `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id, is_synthetic)
       select b.legal_entity_id, b.id, $1, 'Synthetic price per service CI deal', $2, true
       from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
       where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL'
       returning id`, [`SYN-SP-${runTag}`, FIXTURE_USERS.salesDelhiA]);
    dealId = deal!.id;
    dealIds.push(dealId);

    const s = await rpc<{ versionId: string; rowVersion: number; formRules: number }>(owner.client, 'booking_form_start', { p_deal_id: dealId });
    versionId = s.versionId;
    rv = (await rpc<{ rowVersion: number }>(owner.client, 'deal_travellers_save',
      { p_deal_id: dealId, p_expected_row_version: s.rowVersion, p_travellers: TRAVELLERS })).rowVersion;
    const hotel = await rpc<{ itemId: string; rowVersion: number }>(owner.client, 'booking_service_save', {
      p_version_id: versionId, p_expected_row_version: rv, p_item_id: null, p_service_type: 'hotel', p_facts: HOTEL,
      p_purchase_budget_paise: null, p_estimate: { kind: 'hotel', roomRatePaise: '450000', extraBedRatePaise: null, noBedRatePaise: null },
      p_participants: [1, 2], p_request_id: crypto.randomUUID() });
    hotelId = hotel.itemId;
    rv = (await rpc<{ rowVersion: number }>(owner.client, 'booking_trip_save',
      { p_version_id: versionId, p_expected_row_version: hotel.rowVersion, p_fields: TRIP })).rowVersion;

    const before = await rpc<{ model: number; state: string; rows: Array<{ itemId: string; basis: string; stored: boolean }> }>(
      owner.client, 'booking_service_prices', { p_deal_id: dealId });
    expect(before).toMatchObject({ model: 2, state: 'missing' });
    expect(before.rows).toEqual([expect.objectContaining({ itemId: hotelId, basis: 'service', stored: false })]);

    const args = {
      p_version_id: versionId, p_expected_row_version: rv,
      p_lines: [{ itemId: hotelId, basis: 'service', costPaise: COST, markupPaise: MARKUP }],
      p_discounts: [{ itemId: hotelId, amountPaise: DISCOUNT }], p_request_id: crypto.randomUUID(),
    };
    const saved1 = await rpc<{ rowVersion: number; state: string; sellingTotalPaise: string; belowCostItemNos: number[] }>(
      owner.client, 'booking_service_prices_save', args);
    expect(saved1).toMatchObject({ state: 'complete', sellingTotalPaise: TOTAL, belowCostItemNos: [] });
    const replay = await rpc<{ rowVersion: number; outcome?: string }>(owner.client, 'booking_service_prices_save', args);
    expect(replay.rowVersion).toBe(saved1.rowVersion);
    const stale = await rpcError(owner.client, 'booking_service_prices_save', { ...args, p_request_id: crypto.randomUUID() });
    expect(stale).toMatchObject({ code: 'PT409', message: 'version_changed' });
    rv = saved1.rowVersion;

    const card = await rpc<Record<string, unknown>>(owner.client, 'booking_service_prices', { p_deal_id: dealId });
    expect(card).toMatchObject({ model: 2, state: 'complete', editable: true, sellingTotalPaise: TOTAL, grossTotalPaise: SELLING,
      discountTotalPaise: DISCOUNT });
    expect(card.rows).toEqual([expect.objectContaining({ itemId: hotelId, costPaise: COST, markupPaise: MARKUP, sellingPaise: SELLING,
      lineTotalPaise: SELLING, stored: true, stale: false })]);
  });

  it('Purchase and anon get null from the read and not_authorized from the save, with no amount in the error', async () => {
    expect(await rpc(purchase.client, 'booking_service_prices', { p_deal_id: dealId })).toBeNull();
    const anonRead = await stack!.anon().rpc('booking_service_prices', { p_deal_id: dealId });
    expect(anonRead.data ?? null).toBeNull();
    const refused = await rpcError(purchase.client, 'booking_service_prices_save', {
      p_version_id: versionId, p_expected_row_version: rv,
      p_lines: [{ itemId: hotelId, basis: 'service', costPaise: null, markupPaise: '1' }], p_discounts: [], p_request_id: crypto.randomUUID() });
    expect(refused).toMatchObject({ code: '42501', message: 'not_authorized' });
    expect(JSON.stringify({ message: refused.message, hint: refused.hint, details: refused.details })).not.toMatch(MONEY);
  });

  it('deal_hotel_vouchers: Sales may send, Accounts reads only, Purchase gets null and the send refuses Purchase', async () => {
    const mine = await rpc<{ switchOn: boolean; canSend: boolean; gate: string | null; hotels: unknown[] }>(owner.client, 'deal_hotel_vouchers',
      { p_deal_id: dealId });
    expect(mine).toMatchObject({ switchOn: true, canSend: true, gate: 'not_approved', hotels: [] });
    const acc = await rpc<{ canSend: boolean }>(accounts.client, 'deal_hotel_vouchers', { p_deal_id: dealId });
    expect(acc?.canSend ?? false).toBe(false);
    expect(await rpc(purchase.client, 'deal_hotel_vouchers', { p_deal_id: dealId })).toBeNull();
    const refused = await rpcError(purchase.client, 'deal_hotel_voucher_send',
      { p_deal_id: dealId, p_evidence_ids: [crypto.randomUUID()], p_request_id: crypto.randomUUID() });
    expect(refused).toMatchObject({ code: '42501', message: 'not_authorized' });
    const notReady = await rpcError(owner.client, 'deal_hotel_voucher_send',
      { p_deal_id: dealId, p_evidence_ids: [crypto.randomUUID()], p_request_id: crypto.randomUUID() });
    expect(notReady).toMatchObject({ code: '55000', message: 'not_ready', hint: 'not_approved' });
  });
});
