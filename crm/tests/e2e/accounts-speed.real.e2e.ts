import { mkdirSync, writeFileSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import { USERS, asUser, configured, percentile, prepareUsers, q, signIn, since, type UserKey } from './acc-real-support';

/**
 * OPT-IN: runs only with ACCOUNTS_SPEED=1, e.g.
 *   ACCOUNTS_SPEED=1 npx playwright test --config=playwright.real.config.ts tests/e2e/accounts-speed.real.e2e.ts
 * It is a local measurement on the volume seeds, not a CI check; without the
 * opt-in every test here is skipped.
 *
 * Accounts phase speed tests, page part (contract 12.7 = plan 17.3), Track E,
 * in the declutter form (build contract sections 2 and 8, owner 3 December
 * 2026). Production build on the disposable local stack seeded with
 * scripts/perf/accounts-volume.sql, while scripts/perf/accounts-load.mjs runs
 * the 9 background users (ACCOUNTS_LOAD=1 records that it was running).
 * Each measure: one warm-up, then SPEED_RUNS (30) runs; median and p95.
 *   - page ready = the page heading (and, for a list, its first Deal link) is
 *     visible and no request is pending; desktop 1280 px, and phone 375 px
 *     throttled by CDP to 150 ms RTT, 4 Mbit/s down, 1.5 Mbit/s up (AL19);
 *   - the Accounts pages kept by the declutter: Packages to approve (first
 *     page, exact reference search) and Customer payments (first page, next
 *     page by its keyset link);
 *   - notice delay: server response of the causing command -> bell item
 *     visible, with Realtime up and with the WebSocket closed
 *     (page.routeWebSocket, the 30 s fallback path).
 * Results: test-results/accounts-speed.json and a printed table. A miss fails.
 *
 * Declutter: the measured "workspace" was Accounts › Records
 * (`/app/accounts/records`) and the branch dues list was Accounts › Dues; both
 * are hidden areas now (`records`, `dues` in src/app/app/hidden-areas.ts), as
 * is the Tally CSV download (`tally`). They leave the walk; the test checks
 * once, untimed, that the two pages show "Page not found". Their database
 * reads keep their own budgets in tests/supabase/speed-accounts-phase1.real.test.ts.
 */

// Default mode: one measure's miss or error never stops the others (each test asserts its own targets at the end).
test.describe.configure({ mode: 'default' });
// OPT-IN local measurement (not a CI check): runs only with ACCOUNTS_SPEED=1 on a stack seeded with the volume files.
test.skip(!configured || process.env.ACCOUNTS_SPEED !== '1',
  'opt-in speed measurement: set ACCOUNTS_SPEED=1 on the real local stack seeded with scripts/perf/accounts-volume.sql');
test.setTimeout(60 * 60_000);

const RUNS = Number(process.env.SPEED_RUNS ?? 30);
type Row = { measure: string; device: string; medianMs: number; p95Ms: number; targetMs: number; targetOn: 'p95' | 'median'; pass: boolean };
const rows: Row[] = [];
let secrets: Record<UserKey, string>;

async function timed(name: string, device: string, targetMs: number, run: () => Promise<number>, targetOn: 'p95' | 'median' = 'p95') {
  await run();
  const xs: number[] = [];
  for (let i = 0; i < RUNS; i += 1) xs.push(await run());
  const row = { measure: name, device, medianMs: percentile(xs, 50), p95Ms: percentile(xs, 95), targetMs, targetOn,
    pass: (targetOn === 'p95' ? percentile(xs, 95) : percentile(xs, 50)) <= targetMs };
  rows.push(row);
  return row;
}
async function phone(page: Page) {
  await page.setViewportSize({ width: 375, height: 812 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: (4 * 1024 * 1024) / 8,
    uploadThroughput: (1.5 * 1024 * 1024) / 8 });
}

test.beforeAll(async () => {
  const n = (await q<{ n: number }>(`select count(*)::int as n from public.deals where reference like 'SYN-PERF-%'`))[0]?.n ?? 0;
  expect(n, 'run scripts/perf/accounts-volume.sql first').toBeGreaterThanOrEqual(10_000);
  secrets = await prepareUsers();
});

test.afterAll(() => {
  if (!rows.length) return;
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/accounts-speed.json', JSON.stringify({ at: new Date().toISOString(), runs: RUNS, backgroundLoad: process.env.ACCOUNTS_LOAD === '1',
    commit: process.env.GITHUB_SHA ?? null, rows }, null, 2));
  console.info(['measure | device | median | p95 | target | pass', ...rows.map((r) =>
    `${r.measure} | ${r.device} | ${r.medianMs} | ${r.p95Ms} | ${r.targetOn} ≤ ${r.targetMs} | ${r.pass ? 'pass' : 'MISS'}`)].join('\n'));
});

/** A kept page is ready: its page heading is visible and no request is pending (each page is first checked not to be "Page not found"). */
async function pageReady(page: Page) {
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 60_000 });
  await page.waitForLoadState('networkidle');
}
/** A kept list is ready: its first Deal link (to the Accounts deal page) is visible and no request is pending. */
async function listReady(page: Page) {
  await expect(page.locator('main a[href^="/app/accounts/deals/"]').first()).toBeVisible({ timeout: 60_000 });
  await page.waitForLoadState('networkidle');
}

for (const device of ['desktop', 'phone'] as const) {
  test(`Accounts pages kept by the declutter (${device})`, async ({ page }) => {
    if (device === 'phone') await phone(page); else await page.setViewportSize({ width: 1280, height: 860 });
    await signIn(page, 'accA', secrets);
    // Untimed: the pages measured before the declutter are closed.
    for (const path of ['/app/accounts/records', '/app/accounts/dues']) {
      await page.goto(path);
      await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
    }
    // Untimed positive control: the kept pages open (signed in, not the "Page not found" screen).
    for (const path of ['/app/accounts', '/app/accounts/claims']) {
      await page.goto(path);
      await pageReady(page);
      await expect(page, path).not.toHaveURL(/\/sign-in/);
      await expect(page.getByText('Page not found', { exact: true }), path).toHaveCount(0);
    }
    const limit = device === 'phone' ? 3_000 : 1_500;
    await timed('Packages to approve (first page)', device, limit, async () => {
      const t0 = performance.now();
      await page.goto('/app/accounts');
      await pageReady(page);
      return since(t0);
    });
    // A seeded Deal (journeys on the same stack may add Deals the measured person cannot read).
    const seeded = (await q<{ id: string; reference: string }>(`select id, reference from public.deals where reference like 'SYN-PERF-%'
      order by reference limit 1`))[0]!;
    await timed('exact reference search (Packages to approve)', device, 1_000, async () => {
      const t0 = performance.now();
      await page.goto(`/app/accounts?ref=${encodeURIComponent(seeded.reference)}`);
      await expect(page.locator(`main a[href="/app/accounts/deals/${seeded.id}"]`).first()).toBeVisible({ timeout: 60_000 });
      await page.waitForLoadState('networkidle');
      return since(t0);
    });
    await timed('Customer payments (first page)', device, limit, async () => {
      const t0 = performance.now();
      await page.goto('/app/accounts/claims');
      await listReady(page);
      return since(t0);
    });
    // Each run starts from a fresh first page, so the keyset link always opens page 2 (the seed holds 5,000 reported claims).
    await timed('Customer payments (next page, keyset)', device, limit, async () => {
      await page.goto('/app/accounts/claims');
      await listReady(page);
      const more = page.locator('main a[href*="after="]').first();
      await expect(more).toBeVisible();
      const t0 = performance.now();
      await more.click();
      await expect(page).toHaveURL(/[?&]after=/, { timeout: 30_000 });
      await listReady(page);
      return since(t0);
    });
    expect(rows.filter((r) => r.device === device && !r.pass).map((r) => `${r.measure}: ${r.p95Ms} ms`)).toEqual([]);
  });
}

test('notice visible after the causing action: Realtime up (median ≤ 2 s, p95 ≤ 5 s) and after a drop (≤ 35 s)', async ({ page }) => {
  // The measured person must not be flooded by the background load (Accounts get every claim notice): the E2E Purchase
  // person receives one task_assigned notice per run when the Delhi Manager reassigns a seeded Delhi hotel task to them.
  // Badge text: "Notices 12" (no 99+ cap reached in 36 runs).
  await signIn(page, 'purchase', secrets);
  // One distinct seeded Delhi hotel task per run, never handed back, so the unread count only grows.
  const tasks = await q<{ id: string; a: string }>(`select t.id, t.assignee_user_id as a from public.fulfilment_tasks t join public.deals d on d.id = t.deal_id
    where d.reference like 'SYN-PERF-%' and t.department = 'purchase' and t.status = 'in_progress' and t.assignee_user_id <> $1
      and d.branch_id = (select id from public.branches where code = 'DEL' limit 1) order by d.reference limit 80`, [USERS.purchase.id]);
  const MANAGER_DELHI = 'a0000000-0000-4000-8000-000000000005';
  let next = 0;
  const cause = async () => {
    const t = tasks[next]!;
    next += 1;
    const t0 = performance.now();
    await asUser(MANAGER_DELHI, 'select public.purchase_task_reassign($1, $2, $3) as r', [t.id, t.a, USERS.purchase.id]);
    return t0;
  };
  const back = async () => undefined;
  // Notices on for this measure only (audited admin command as the fixture super admin); switched off again at the end.
  const SUPER = 'a0000000-0000-4000-8000-000000000007';
  await asUser(SUPER, 'select public.admin_set_notices_enabled($1, $2) as r', [true, 'Synthetic: notice delay measure (local stack)']);
  try {
  await page.goto('/app');
  const countBadge = () => page.getByRole('button', { name: /notices|notifications|bell/i }).first().innerText();
  const live = await timed('notice delay (Realtime up)', 'desktop', 5_000, async () => {
    const before = await countBadge();
    const t0 = await cause();
    await expect.poll(countBadge, { timeout: 40_000, intervals: [100] }).not.toBe(before);
    const ms = since(t0);
    await back();
    return ms;
  });
  expect(live.medianMs, 'median ≤ 2 s').toBeLessThanOrEqual(2_000);
  await page.routeWebSocket(/realtime/, (ws) => ws.close());
  await page.reload();
  const runs = Math.min(RUNS, 5);
  const xs: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const before = await countBadge();
    const t0 = await cause();
    await expect.poll(countBadge, { timeout: 60_000, intervals: [250] }).not.toBe(before);
    xs.push(since(t0));
    await back();
  }
  rows.push({ measure: `notice delay (Realtime closed, ${runs} runs)`, device: 'desktop', medianMs: percentile(xs, 50), p95Ms: percentile(xs, 95),
    targetMs: 35_000, targetOn: 'p95', pass: percentile(xs, 95) <= 35_000 });
  } finally {
    await asUser(SUPER, 'select public.admin_set_notices_enabled($1, $2) as r', [false, 'Synthetic: notice delay measure finished (local stack)']);
  }
  expect(rows.filter((r) => r.measure.startsWith('notice') && !r.pass)).toEqual([]);
});
