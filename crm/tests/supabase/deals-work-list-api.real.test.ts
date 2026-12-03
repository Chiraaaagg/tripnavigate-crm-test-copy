import type { SupabaseClient } from '@supabase/supabase-js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isRealStackRequired } from '@/lib/config';
import { loadMyWorkList } from '@/modules/fulfilment/server/work-list';
import { MY_WORK_LIST_KINDS } from '@/modules/fulfilment/work-list';
import { FIXTURE_EMAILS, FIXTURE_USERS } from '../helpers/db';
import { createRealStack, resolveRealStackEnv, type SignedIn } from '../helpers/real-stack';

/**
 * Deals work filters (migration 20261211000100, independent review P2-2): the
 * REAL Data API path. public.my_work_list exists twice, (text, jsonb, integer)
 * and (text, jsonb, integer, boolean), neither with defaults. PostgREST picks
 * the overload from the named arguments, so this suite calls it through
 * PostgREST (supabase-js rpc, signed in as a Sales owner at aal2) both ways:
 *   3 named arguments (p_kind, p_after, p_limit)   -> the B1-3 read, newest first
 *   4 named arguments (+ p_oldest_first)           -> longest waiting first
 * and proves each resolves without overload ambiguity (no PGRST203), pages
 * with the keyset cursor through the API, and returns exactly this run's
 * Deals in the expected order with the allowlisted keys; the app loader
 * (loadMyWorkList) gets the same rows; the list length equals the Home number.
 *
 * Setup (local owner connection only): three synthetic Delhi Deals
 * (SYN-DWF-<run>-n) owned by Synthetic Sales Delhi A, each with one bare draft
 * version saved long ago (distinct times). No switch is changed. Removed with
 * their rows afterwards (guard triggers suspended inside the cleanup
 * transaction, as b1-journey.real.test.ts does). Runs only with the
 * real-stack configuration and TEST_DATABASE_URL; FAILS (never skips) when
 * REQUIRE_REAL_STACK=1 and anything is missing.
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
  if (!LOCAL_HOSTS.has(new URL(url).hostname)) throw new Error('Deals work list API setup runs only against a local database');
  return url;
}
const dbUrl = env ? databaseUrl() : null;
const enabled = env !== null && dbUrl !== null;

const VIEWER = FIXTURE_USERS.salesDelhiA;
const runTag = Math.random().toString(36).slice(2, 8).toUpperCase();
/** Oldest first: index 0 waited longest. */
const dealIds: string[] = [];
const ROW_KEYS = ['branchId', 'dealId', 'reference', 'since', 'title', 'versionNo'];

type Row = { dealId: string; reference: string; title: string; branchId: string; versionNo?: number; since: string };
type Page = { applies: boolean; available?: boolean; reason?: string; rows?: Row[]; hasMore?: boolean; next?: { since: string; dealId: string } | null };

let sales: SignedIn;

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

/** One Data API call with exactly the named arguments given (the overload PostgREST must pick). */
async function call(client: SupabaseClient, args: Record<string, unknown>): Promise<Page> {
  const { data, error } = await client.rpc('my_work_list', args);
  // PGRST203 = "Could not choose the best candidate function" (overload ambiguity).
  expect(error, `my_work_list(${Object.keys(args).join(', ')})`).toBeNull();
  return data as Page;
}

/** Every row of a kind through the API, following the cursor (small pages prove the keyset through PostgREST). */
async function everyRow(client: SupabaseClient, kind: string, order: 'three' | 'oldest' | 'newest4', limit = 2): Promise<Row[]> {
  const out: Row[] = [];
  let after: Page['next'] = null;
  for (let i = 0; i < 500; i += 1) {
    const args: Record<string, unknown> = { p_kind: kind, p_after: after, p_limit: limit };
    if (order !== 'three') args.p_oldest_first = order === 'oldest';
    const page = await call(client, args);
    expect(page).toMatchObject({ applies: true, available: true });
    out.push(...(page.rows ?? []));
    if (!page.hasMore) return out;
    after = page.next ?? null;
  }
  throw new Error('pagination did not end');
}

const mine = (rows: Row[]) => rows.filter((r) => dealIds.includes(r.dealId));

beforeAll(async () => {
  if (!enabled) return;
  // SYNTHETIC FIXTURE: three Delhi Deals of Sales Delhi A with one bare draft each,
  // saved 30 days + 3 h / 2 h / 1 h ago (so the first waited longest).
  await ownerTransaction(async (client) => {
    for (let n = 1; n <= 3; n += 1) {
      const { rows } = await client.query<{ id: string }>(
        `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id)
         select b.legal_entity_id, b.id, $1, $2, $3
         from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
         where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL'
         returning id`,
        [`SYN-DWF-${runTag}-${n}`, `Synthetic work list API deal ${n}`, VIEWER],
      );
      dealIds.push(rows[0]!.id);
      await client.query(
        `insert into public.booking_versions (deal_id, legal_entity_id, branch_id, version_no, service_type, status, content_hash, created_by)
         select d.id, d.legal_entity_id, d.branch_id, 1, 'package', 'draft', encode(sha256(($2 || d.id::text)::bytea), 'hex'), d.owner_user_id
         from public.deals d where d.id = $1`,
        [rows[0]!.id, 'syn-dwf-'],
      );
      await client.query(`update public.booking_versions set updated_at = now() - interval '30 days' - ($2 || ' hours')::interval
                          where deal_id = $1 and status = 'draft'`, [rows[0]!.id, String(4 - n)]);
    }
  });
  sales = await stack!.signInAal2(FIXTURE_EMAILS.salesDelhiA, VIEWER);
}, 120_000);

afterAll(async () => {
  let firstError: unknown = null;
  try {
    if (enabled && dealIds.length > 0) {
      // Local disposable database only: replica mode suspends the guard and append-only triggers for this transaction.
      await ownerTransaction(async (client) => {
        await client.query('set local session_replication_role = replica');
        const versions = 'select id from public.booking_versions where deal_id = any($1::uuid[])';
        for (const sql of [
          `delete from public.outbox_events where aggregate_id in (${versions})`,
          'delete from public.booking_versions where deal_id = any($1::uuid[])',
          'delete from public.deal_assignments where deal_id = any($1::uuid[])',
          'delete from public.deals where id = any($1::uuid[])',
        ]) await client.query(sql, [dealIds]);
      }).catch((error: unknown) => {
        firstError ??= error;
      });
    }
  } finally {
    await stack?.cleanup();
  }
  if (firstError) throw firstError;
});

describe.skipIf(!enabled)('my_work_list through the Data API (PostgREST overloads)', () => {
  it('three named arguments resolve to the B1-3 read: newest first, this run’s drafts with allowlisted keys only', async () => {
    const rows = await everyRow(sales.client, 'drafts', 'three');
    const own = mine(rows);
    expect(own.map((r) => r.dealId)).toEqual([...dealIds].reverse());
    expect(own.map((r) => r.reference)).toEqual([3, 2, 1].map((n) => `SYN-DWF-${runTag}-${n}`));
    for (const r of own) {
      expect(Object.keys(r).sort()).toEqual(ROW_KEYS);
      expect(r).toMatchObject({ versionNo: 1, title: expect.stringMatching(/^Synthetic work list API deal [123]$/) });
    }
    // Whole list newest first, every Deal once.
    const since = rows.map((r) => r.since);
    expect([...since].sort().reverse()).toEqual(since);
    expect(new Set(rows.map((r) => r.dealId)).size).toBe(rows.length);
  });

  it('four named arguments (p_oldest_first true) resolve to the new read: longest waiting first, same rows', async () => {
    const rows = await everyRow(sales.client, 'drafts', 'oldest');
    expect(mine(rows).map((r) => r.dealId)).toEqual(dealIds);
    const since = rows.map((r) => r.since);
    expect([...since].sort()).toEqual(since);
    expect(new Set(rows.map((r) => r.dealId)).size).toBe(rows.length);
    // Same set of Deals as the three-argument read, only the order differs.
    const three = await everyRow(sales.client, 'drafts', 'three');
    expect(rows.map((r) => r.dealId).sort()).toEqual(three.map((r) => r.dealId).sort());
  });

  it('four arguments with p_oldest_first false equal the three-argument reply exactly', async () => {
    const three = await call(sales.client, { p_kind: 'drafts', p_after: null, p_limit: 50 });
    const four = await call(sales.client, { p_kind: 'drafts', p_after: null, p_limit: 50, p_oldest_first: false });
    expect(four).toEqual(three);
  });

  it('every kind resolves both ways without ambiguity; missing details holds this run’s bare drafts', async () => {
    for (const kind of MY_WORK_LIST_KINDS) {
      for (const args of [
        { p_kind: kind, p_after: null, p_limit: 50 },
        { p_kind: kind, p_after: null, p_limit: 50, p_oldest_first: true },
      ]) {
        const page = await call(sales.client, args);
        // needs_booking follows the intake prompt switch (unchanged here): either reply is a valid page.
        if (kind === 'needs_booking' && page.available === false) expect(page).toEqual({ applies: true, available: false, reason: 'switched_off' });
        else expect(page).toMatchObject({ applies: true, available: true, hasMore: expect.any(Boolean) });
      }
    }
    expect(mine(await everyRow(sales.client, 'missing_details', 'oldest')).map((r) => r.dealId)).toEqual(dealIds);
    expect(mine(await everyRow(sales.client, 'missing_details', 'three')).map((r) => r.dealId)).toEqual([...dealIds].reverse());
  });

  it('the list length equals the Home number (draftsToContinue) in both orders', async () => {
    const { data, error } = await sales.client.rpc('my_work_counts');
    expect(error).toBeNull();
    const counts = data as Record<string, number | null>;
    expect((await everyRow(sales.client, 'drafts', 'oldest', 50)).length).toBe(counts.draftsToContinue);
    expect((await everyRow(sales.client, 'drafts', 'three', 50)).length).toBe(counts.draftsToContinue);
    expect((await everyRow(sales.client, 'missing_details', 'oldest', 50)).length).toBe(counts.missingDetails);
  });

  it('the app loader on the real client sends the right overload and gets the same rows', async () => {
    const staff = { supabase: sales.client } as never;
    const viaLoader = async (oldestFirst: boolean) => {
      const ids: string[] = [];
      let after: { since: string; dealId: string } | null = null;
      for (let i = 0; i < 500; i += 1) {
        const result = await loadMyWorkList(staff, 'drafts', { limit: 2, after, ...(oldestFirst ? { oldestFirst: true } : {}) });
        expect(result.state).toBe('ok');
        const page = result.state === 'ok' ? result.page : null;
        if (!page || !page.applies || !page.available) throw new Error('drafts page not available');
        ids.push(...page.rows.map((r) => r.dealId));
        if (!page.hasMore) return ids;
        after = page.next;
      }
      throw new Error('pagination did not end');
    };
    expect((await viaLoader(true)).filter((id) => dealIds.includes(id))).toEqual(dealIds);
    expect((await viaLoader(false)).filter((id) => dealIds.includes(id))).toEqual([...dealIds].reverse());
  });
});
