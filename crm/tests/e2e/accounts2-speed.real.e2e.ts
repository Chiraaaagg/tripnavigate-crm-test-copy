import { mkdirSync, writeFileSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import { percentile, since } from './acc-real-support';
import {
  HOTEL, type UserKey, approveBooking, configured, confirmedBooking, freshDeal, prepareUsers, q, restoreSwitches, saveSwitches, signIn, stamp, switchesOn,
  verifiedCash,
} from './acc2-real-support';

/**
 * OPT-IN: runs only with ACCOUNTS_SPEED=1, e.g.
 *   ACCOUNTS_SPEED=1 npx playwright test --config=playwright.real.config.ts tests/e2e/accounts2-speed.real.e2e.ts
 * It is a local measurement on the volume seeds, not a CI check; without the
 * opt-in every test here is skipped.
 *
 * Accounts Phase 2 speed tests, page part (contract 12.5 = plan C13), Track F,
 * in the declutter form (build contract sections 2 and 8, owner 3 December
 * 2026). Production build on the disposable local stack seeded with
 * scripts/perf/accounts-volume.sql and scripts/perf/accounts2-volume.sql,
 * while scripts/perf/accounts-load.mjs and accounts2-load.mjs run the
 * background users (ACCOUNTS_LOAD=1 records it). Each measure: one warm-up,
 * then SPEED_RUNS (30) runs; median and p95. Desktop 1280 px and phone
 * 375 px throttled by CDP (150 ms RTT, 4 Mbit/s down, 1.5 Mbit/s up), as
 * Phase 1.
 *
 * Page budgets of the pages the declutter keeps (≤ 1.5 s desktop, ≤ 3 s
 * phone): the Deal page Money tab as the Sales owner, Approvals as the branch
 * Manager, and the Accounts deal page on a seeded Deal. Page ready = the page
 * heading is visible and no request is pending (the cards inside these pages
 * are being rebuilt by the declutter screen slices, so no card heading is
 * awaited).
 *
 * Left the walk with the declutter: Accounts › Documents and Accounts ›
 * Refunds (hidden areas `customer_documents` and `refunds`; checked once,
 * untimed, to show "Page not found"), the Deal and Accounts deal page refund
 * and document cards, Approvals › Refunds, and the customer document draft
 * and PDF timing, which returns with the billing build (BL). Their database
 * reads keep their budgets in tests/supabase/speed-accounts-phase3.real.test.ts.
 * Results: test-results/accounts2-speed.json and a printed table. A miss fails.
 * Teardown restores every switch it turned on.
 */

test.describe.configure({ mode: 'default' });
// OPT-IN local measurement (not a CI check): runs only with ACCOUNTS_SPEED=1 on a stack seeded with the volume files.
test.skip(!configured || process.env.ACCOUNTS_SPEED !== '1',
  'opt-in speed measurement: set ACCOUNTS_SPEED=1 on the real local stack seeded with scripts/perf/accounts-volume.sql and accounts2-volume.sql');
test.setTimeout(60 * 60_000);

const RUNS = Number(process.env.SPEED_RUNS ?? 30);
type Row = { measure: string; device: string; medianMs: number; p95Ms: number; targetMs: number; pass: boolean };
const rows: Row[] = [];
let secrets: Record<UserKey, string>;

async function timed(name: string, device: string, targetMs: number, run: () => Promise<number>, runs = RUNS) {
  await run();
  const xs: number[] = [];
  for (let i = 0; i < runs; i += 1) xs.push(await run());
  const row = { measure: name, device, medianMs: percentile(xs, 50), p95Ms: percentile(xs, 95), targetMs, pass: percentile(xs, 95) <= targetMs };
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
/** Page ready: the page heading is visible and no request is pending (each page is first checked not to be "Page not found"). */
async function ready(page: Page) {
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 60_000 });
  await page.waitForLoadState('networkidle');
}

test.beforeAll(async () => {
  const n = (await q<{ n: number }>(`select count(*)::int as n from public.customer_documents where number like 'SYN-PERF-%'`))[0]?.n ?? 0;
  expect(n, 'run scripts/perf/accounts2-volume.sql first').toBeGreaterThanOrEqual(8_000);
  await saveSwitches();
  secrets = await prepareUsers();
  await switchesOn();
});
test.afterAll(async () => {
  await restoreSwitches();
  if (rows.length) {
    mkdirSync('test-results', { recursive: true });
    writeFileSync('test-results/accounts2-speed.json', JSON.stringify({ at: new Date().toISOString(), runs: RUNS, backgroundLoad: process.env.ACCOUNTS_LOAD === '1',
      rows }, null, 2));
    console.info(['measure | device | median ms | p95 ms | target | pass', ...rows.map((r) =>
      `${r.measure} | ${r.device} | ${r.medianMs} | ${r.p95Ms} | ≤ ${r.targetMs} | ${r.pass ? 'pass' : 'MISS'}`)].join('\n'));
  }
});

let keptDealId: string | null = null;
/** SYNTHETIC FIXTURE STEP (not timed): booking approved and ₹5,000 received on a fresh Deal owned by the E2E Sales person. */
async function keptDeal(): Promise<string> {
  if (keptDealId) return keptDealId;
  const id = await freshDeal(`ACC2SPK-${stamp}`);
  const v = await confirmedBooking(id, [['hotel', HOTEL]], 300);
  await approveBooking(id, v.versionId);
  await verifiedCash(id, '500000', 300);
  keptDealId = id;
  return id;
}

const PAGES: Array<{ name: string; who: UserKey; path: () => Promise<string> }> = [
  // The Deal page Money tab as the Sales owner (SYN-PERF Deals are not visible on the Deal page to the E2E staff).
  { name: 'Deal page, Money tab', who: 'sales', path: async () => `/app/deals/${await keptDeal()}?tab=money` },
  { name: 'Approvals', who: 'manager', path: async () => '/app/approvals' },
  // Accounts deal page on a seeded SYN-PERF Deal with receipts, default tab (the seed's receipt snapshots carry versionNo).
  { name: 'Accounts deal page (SYN-PERF)', who: 'accA', path: async () =>
    `/app/accounts/deals/${(await q<{ id: string }>(`select r.deal_id as id from public.customer_receipts r join public.deals d on d.id = r.deal_id
      where d.reference like 'SYN-PERF-%' order by d.reference limit 1`))[0]!.id}` },
];

/** The pages measured before the declutter that are hidden areas now (issues batch 6 reopened /app/accounts/documents as Bills). */
const CLOSED = ['/app/accounts/refunds'] as const;

test('pages measured before the declutter are closed (untimed)', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await ctx.newPage();
  await signIn(page, 'accA', secrets);
  for (const path of CLOSED) {
    await page.goto(path);
    await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
  }
  await ctx.close();
});

for (const p of PAGES) {
  test(`${p.name}: ≤ 1.5 s desktop, ≤ 3 s phone`, async ({ browser }) => {
    for (const device of ['desktop', 'phone'] as const) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
      const page = await ctx.newPage();
      await signIn(page, p.who, secrets);
      if (device === 'phone') await phone(page);
      const path = await p.path();
      // Untimed positive control: the kept page opens (signed in, not the "Page not found" screen).
      await page.goto(path);
      await ready(page);
      await expect(page, path).not.toHaveURL(/\/sign-in/);
      await expect(page.getByText('Page not found', { exact: true }), path).toHaveCount(0);
      await timed(p.name, device, device === 'desktop' ? 1500 : 3000, async () => {
        const t0 = performance.now();
        await page.goto(path);
        await ready(page);
        return since(t0);
      });
      await ctx.close();
    }
    expect(rows.filter((r) => r.measure === p.name && !r.pass).map((r) => `${r.device}: p95 ${r.p95Ms} ms`)).toEqual([]);
  });
}
