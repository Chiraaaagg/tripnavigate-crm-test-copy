import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MY_WORK_LIST_KINDS, type MyWorkListKind } from '@/modules/fulfilment/work-list';
import { type Actor, FIXTURE_USERS as U, assertDatabaseUrlNotOperational, claimsFor } from '../helpers/db';

/**
 * OPT-IN: runs only with DEALS_FILTERS_SPEED=1 (and TEST_DATABASE_URL), e.g.
 *   DEALS_FILTERS_SPEED=1 npx vitest run --project supabase tests/supabase/speed-deals-filters.real.test.ts
 * Without the opt-in the suite is skipped (the ordinary real-stack run).
 *
 * Deals work filters speed (redesign leftovers plan 3.3, independent review
 * P2-1). Needs the REAL local stack seeded with scripts/seed-local.mjs and then
 * scripts/perf/deals-filters-volume.sql (10,000 synthetic Delhi Deals, a
 * quarter per my_work_list kind). Refuses non-loopback URLs.
 *
 * For each kind (drafts, missing_details, returned, needs_booking): the first
 * page (50) longest waiting first through my_work_list(kind, after, limit,
 * true) as the Sales owner and as the Delhi branch Manager, the next page
 * (keyset) as the Sales owner, and the B1-3 three-argument read (newest
 * first, the Home path). Each read runs SPEED_RUNS (30) times after one
 * warm-up as the signed-in role (the JWT claims and SET LOCAL ROLE
 * authenticated PostgREST uses), every run in a rolled-back transaction in
 * which the intake prompt switch is on (needs_booking applies only then).
 * `explain (analyze, buffers)` of the Sales owner's first page is printed per
 * kind, with the plans of the statements inside the read when the database
 * allows auto_explain for this session. Last, the Home numbers for drafts and
 * missing details (my_work_counts) equal the full list lengths for both actors,
 * and my_work_counts itself is timed against the same budget.
 *
 * Budget: 300 ms p95 per read. On the shared CI runner a miss is a WARNING,
 * not a failure (owner decision of 17 November 2026 for speed budgets): it is
 * recorded in test-results/speed-deals-filters.json, printed as a GitHub
 * warning and in the table, and the release record must name it. Wrong rows
 * (an empty page, a short page, the wrong order) DO fail.
 */

const url = process.env.TEST_DATABASE_URL?.trim() ?? '';
/** Opt-in only (see the header): the ordinary real-stack run skips this suite. */
const speed = process.env.DEALS_FILTERS_SPEED === '1' && url !== '';
const RUNS = Number(process.env.SPEED_RUNS ?? 30);
const BUDGET_MS = 300;
const PAGE = 50;
type Result = { measure: string; kind: MyWorkListKind | 'home_counts'; medianMs: number; p95Ms: number; targetMs: number; targetOn: 'p95'; pass: boolean; rows: number };
type Page = { applies: boolean; available?: boolean; rows?: Array<{ dealId: string; since: string }>; hasMore?: boolean; next?: { since: string; dealId: string } | null };
const results: Result[] = [];
const plans: Array<{ kind: MyWorkListKind; plan: string; nested: string }> = [];

let c: pg.Client;
let seeded = 0;
const SALES: Actor = { userId: U.salesDelhiA };
const MANAGER: Actor = { userId: U.managerDelhi };
const OLDEST = 'select public.my_work_list($1, $2::jsonb, $3, true) as r';
const NEWEST = 'select public.my_work_list($1, $2::jsonb, $3) as r';
const COUNTS = 'select public.my_work_counts() as r';
type Counts = Record<string, number | null>;
/** The Home number each list mirrors (drafts and missing details: the kinds 20261211000150 speeds up). */
const COUNT_KEY = { drafts: 'draftsToContinue', missing_details: 'missingDetails' } as const;

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};

/** Claims and role of `actor` inside the open transaction, with the intake prompt on (rolled back with the run). */
async function enter(actor: Actor) {
  await c.query('update public.workflow_settings set intake_prompt_enabled = true where id and not intake_prompt_enabled');
  await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claimsFor(actor))]);
  await c.query('set local role authenticated');
}

async function asActor<T>(actor: Actor, fn: () => Promise<T>): Promise<T> {
  await c.query('begin');
  try {
    await enter(actor);
    return await fn();
  } finally {
    await c.query('rollback');
  }
}

const read = (actor: Actor, sql: string, params: unknown[]) => asActor(actor, async () => (await c.query<{ r: Page }>(sql, params)).rows[0]!.r);

/**
 * 1 warm-up + RUNS timed runs, each in its own rolled-back transaction.
 * `rowsOf` gives the recorded row number (a page length; for Home counts the drafts number).
 */
async function measure(name: string, kind: Result['kind'], actor: Actor, sql: string, params: unknown[],
  rowsOf: (r: Page) => number = (r) => r.rows?.length ?? 0): Promise<Result> {
  const times: number[] = [];
  let rows = 0;
  for (let i = 0; i <= RUNS; i += 1) {
    const ms = await asActor(actor, async () => {
      const t0 = performance.now();
      const r = await c.query<{ r: Page }>(sql, params);
      const elapsed = performance.now() - t0;
      rows = rowsOf(r.rows[0]!.r);
      return elapsed;
    });
    if (i > 0) times.push(ms);
  }
  const p95 = pct(times, 95);
  const row: Result = { measure: name, kind, medianMs: Math.round(pct(times, 50)), p95Ms: Math.round(p95), targetMs: BUDGET_MS, targetOn: 'p95',
    pass: p95 <= BUDGET_MS, rows };
  results.push(row);
  return row;
}

/**
 * `explain (analyze, buffers)` of one read, plus (best effort) the plans of the
 * statements inside the definer function through auto_explain at NOTICE level.
 */
async function explain(kind: MyWorkListKind, actor: Actor, sql: string, params: unknown[]) {
  const plan = await asActor(actor, async () => (await c.query(`explain (analyze, buffers, format text) ${sql}`, params)).rows
    .map((r: Record<string, string>) => r['QUERY PLAN']).join('\n'));
  const notices: string[] = [];
  const onNotice = (msg: { message?: string | undefined }) => {
    if (msg.message) notices.push(msg.message);
  };
  let nested = '';
  c.on('notice', onNotice);
  try {
    await c.query('begin');
    try {
      await c.query(`load 'auto_explain'`);
      for (const setting of ['log_min_duration = 0', 'log_analyze = on', 'log_buffers = on', 'log_timing = on', 'log_nested_statements = on', `log_level = 'notice'`]) {
        await c.query(`set local auto_explain.${setting}`);
      }
      await enter(actor);
      // Only the read itself and the statements inside it (not the switch update or the claims).
      notices.length = 0;
      await c.query(sql, params);
      nested = notices.length ? notices.join('\n\n') : 'auto_explain loaded but reported no plans';
    } catch (error) {
      nested = `plans inside the read not available here (${error instanceof Error ? error.message : String(error)})`;
    } finally {
      await c.query('rollback');
    }
  } finally {
    c.off('notice', onNotice);
  }
  plans.push({ kind, plan, nested });
  console.info(`=== explain (analyze, buffers): my_work_list('${kind}') first page, Sales owner, longest waiting first ===\n${plan}\n`
    + `--- statements inside the read ---\n${nested}\n`);
}

beforeAll(async () => {
  if (!speed) return;
  await assertDatabaseUrlNotOperational(url);
  c = new pg.Client({ connectionString: url });
  await c.connect();
  seeded = (await c.query<{ n: number }>(`select count(*)::int as n from public.deals
    where reference like 'SYN-DWF-PERF-%' or (source_portal = 'synthetic-portal.example.test' and source_deal_id between 600001 and 610000)`)).rows[0]!.n;
}, 120_000);

afterAll(async () => {
  if (results.length) {
    mkdirSync('test-results', { recursive: true });
    writeFileSync(join('test-results', 'speed-deals-filters.json'), JSON.stringify({ at: new Date().toISOString(), runs: RUNS, deals: seeded,
      budget: { ms: BUDGET_MS, on: 'p95', onMiss: 'warning on the shared CI runner' }, commit: process.env.GITHUB_SHA ?? null, results, plans }, null, 2));
    console.info(['measure | rows | median ms | p95 ms | target | result', ...results.map((r) =>
      `${r.measure} | ${r.rows} | ${r.medianMs} | ${r.p95Ms} | p95 ≤ ${r.targetMs} | ${r.pass ? 'within budget' : 'MISS (warning)'}`)].join('\n'));
    for (const r of results.filter((x) => !x.pass)) {
      console.info(`::warning title=Speed budget missed on the CI runner::${r.measure}: p95 ${r.p95Ms} ms > ${r.targetMs} ms (information only)`);
    }
  }
  await c?.end();
});

describe.skipIf(!speed)('Deals work filters speed (10,000 synthetic Deals, plan 3.3)', () => {
  it('seeded volume present', () => {
    expect(seeded, 'run scripts/perf/deals-filters-volume.sql on this local stack first').toBeGreaterThanOrEqual(10_000);
  });

  for (const kind of MY_WORK_LIST_KINDS) {
    it(`${kind}: first page, next page and the Home read within ${BUDGET_MS} ms p95 (a miss is a warning); full pages in order`, async () => {
      expect(seeded).toBeGreaterThanOrEqual(10_000);
      // The rows are right before they are timed: full first pages, longest waiting first, more to come.
      for (const actor of [SALES, MANAGER]) {
        const first = await read(actor, OLDEST, [kind, null, PAGE]);
        expect(first, `${kind} as ${actor.userId}`).toMatchObject({ applies: true, available: true, hasMore: true });
        expect(first.rows).toHaveLength(PAGE);
        const since = first.rows!.map((r) => r.since);
        expect([...since].sort()).toEqual(since);
      }
      const first = await read(SALES, OLDEST, [kind, null, PAGE]);
      const next = await read(SALES, OLDEST, [kind, JSON.stringify(first.next), PAGE]);
      expect(next.rows).toHaveLength(PAGE);
      expect(next.rows!.some((r) => first.rows!.some((f) => f.dealId === r.dealId))).toBe(false);

      await measure(`${kind} · Sales owner · first page, longest waiting first`, kind, SALES, OLDEST, [kind, null, PAGE]);
      await measure(`${kind} · branch Manager · first page, longest waiting first`, kind, MANAGER, OLDEST, [kind, null, PAGE]);
      await measure(`${kind} · Sales owner · next page (keyset)`, kind, SALES, OLDEST, [kind, JSON.stringify(first.next), PAGE]);
      await measure(`${kind} · Sales owner · Home read (3 arguments, newest first)`, kind, SALES, NEWEST, [kind, null, PAGE]);
      await explain(kind, SALES, OLDEST, [kind, null, PAGE]);
      expect(results.filter((r) => r.kind === kind).every((r) => r.rows === PAGE)).toBe(true);
    }, 900_000);
  }

  it(`Home counts: drafts and missing details equal the full list lengths; my_work_counts within ${BUDGET_MS} ms p95 (a miss is a warning)`, async () => {
    expect(seeded).toBeGreaterThanOrEqual(10_000);
    for (const actor of [SALES, MANAGER]) {
      const counts = await asActor(actor, async () => (await c.query<{ r: Counts }>(COUNTS)).rows[0]!.r);
      for (const [kind, key] of Object.entries(COUNT_KEY) as Array<[keyof typeof COUNT_KEY, string]>) {
        let n = 0;
        let after: Page['next'] = null;
        for (let i = 0; ; i += 1) {
          expect(i, `${kind} pagination ends`).toBeLessThan(1000);
          const p = await read(actor, OLDEST, [kind, after ? JSON.stringify(after) : null, PAGE]);
          n += p.rows?.length ?? 0;
          if (!p.hasMore) break;
          after = p.next ?? null;
        }
        expect(n, `${kind} as ${actor.userId}`).toBeGreaterThan(PAGE);
        expect({ actor: actor.userId, kind, n }).toEqual({ actor: actor.userId, kind, n: counts[key] });
      }
    }
    for (const [actor, who] of [[SALES, 'Sales owner'], [MANAGER, 'branch Manager']] as const) {
      const r = await measure(`Home counts · ${who} · my_work_counts()`, 'home_counts', actor, COUNTS, [], (x) => Number((x as unknown as Counts).draftsToContinue ?? 0));
      expect(r.rows).toBeGreaterThan(PAGE);
    }
  }, 900_000);
});
