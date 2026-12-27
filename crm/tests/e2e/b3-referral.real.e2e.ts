import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { cspRecorder, enrolTotpViaUi, signInViaUi, withDb } from '../helpers/browser-journey';
import { isLoopbackDatabaseUrl, isLoopbackUrl } from '../helpers/test-env.mjs';

/**
 * Direction A Batch 3 browser journey, declutter DC1 form (build contract
 * section 8), against a REAL local Supabase stack served by the production
 * build (playwright.real.config.ts, project real-journey). The lead runs it at
 * the gate; never against a hosted database. The file keeps its name because
 * ci.yml lists it as a required journey.
 *
 * Before the declutter Sales opened Quotations → New quotation → Referral (a
 * customer not in Bitrix yet), priced and accepted the quotation, linked the
 * referral draft to the Won Bitrix Deal and started the booking from the
 * quotation; with the switch off no new draft was offered, and a closed draft
 * stayed openable by its reference. Quotations, itineraries and referral
 * drafts are now a hidden area (owner, 3 December 2026): off the menu, every
 * address answers "Page not found" and every action refuses. So this journey
 * proves what the contract names for after the change:
 *
 *   - Sales has no Quotations or Itineraries menu link, and every referral,
 *     quotation and itinerary address answers "Page not found", with the
 *     referral drafts switch On and again with it Off;
 *   - a Won Deal from Bitrix (SQL stand-in, as the sync stores it, no Lead
 *     behind it) starts a booking: "Start booking" on the Deal opens step 1 of
 *     an EMPTY booking (a draft version exists, nothing came from a
 *     quotation); the Deal's Documents tab (also under the retired
 *     ?tab=quotations address) has no "Referral drafts for this deal" part;
 *     no quotation is linked to the Deal;
 *   - a Purchase user has no such menu link and gets "Page not found" too.
 *
 * The old referral rules stay covered by tests/db/batch3-referral-*.
 *
 * Fixture steps (synthetic, local only, audited reasons): the synthetic
 * entity and users of the Accounts journey, one run Purchase user, the
 * referral_drafts and service_items_enabled switches and the local real-Deal
 * booking gate for the run (all restored afterwards), the Deal header as the
 * Bitrix sync would store it.
 *
 * Skips without a real stack; fails (never skips) when REQUIRE_REAL_STACK=1.
 */

const fixturePassword = process.env.LOCAL_FIXTURE_PASSWORD;
const databaseUrl = process.env.TEST_DATABASE_URL;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const secretKey = process.env.SUPABASE_SECRET_KEY;
const configured = Boolean(fixturePassword && databaseUrl && supabaseUrl && secretKey);

if (process.env.REQUIRE_REAL_STACK === '1' && !configured) {
  throw new Error('REQUIRE_REAL_STACK=1 but LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, the Supabase URL or the secret key is missing: the Batch 3 referral journey must run, not skip.');
}
if (configured && (!isLoopbackUrl(supabaseUrl) || !isLoopbackDatabaseUrl(databaseUrl))) {
  throw new Error('The Batch 3 referral journey runs only against a loopback Supabase stack and database.');
}

const ENTITY_ID = 'e0000000-0000-4000-8000-0000000000f0';
const ENTITY_CODE = 'SYNTHETIC_FIN';
const BRANCH_CODE = 'FBR';
const PORTAL = 'SYNTHETIC_MEMBER_0001';
const USERS = {
  a: { id: 'a0000000-0000-4000-8000-000000000101', email: 'accounts.fin.a@example.test', name: 'Synthetic Accounts Finance A' },
  b: { id: 'a0000000-0000-4000-8000-000000000102', email: 'accounts.fin.b@example.test', name: 'Synthetic Accounts Finance B' },
  sales: { id: 'a0000000-0000-4000-8000-000000000103', email: 'sales.fin@example.test', name: 'Synthetic Sales Finance' },
} as const;
const shotDir = 'test-results/real-journey/b3-referral';
const noPersist = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } as const;
const db = <T>(fn: Parameters<typeof withDb<T>>[1]) => withDb(databaseUrl!, fn);

let saved: { referral: boolean; items: boolean; realBooking: boolean } | null = null;

/** Audited switch change for the run (the settings trigger records the reason). */
async function setSwitches(values: { referral?: boolean; items?: boolean; realBooking?: boolean }, reason: string) {
  await db(async (client) => {
    await client.query(`select set_config('tripnavigate.change_reason', $1, false)`, [`b3-referral.real.e2e.ts: ${reason}`]);
    if (values.referral !== undefined) await client.query('update public.workflow_settings set referral_drafts = $1 where id', [values.referral]);
    if (values.items !== undefined) await client.query('update public.workflow_settings set service_items_enabled = $1 where id', [values.items]);
    if (values.realBooking !== undefined) await client.query('update public.booking_settings set real_booking_enabled = $1 where id', [values.realBooking]);
  });
}

async function loadFixture(fixtureFile: string) {
  await db(async (client) => {
    const { rows } = await client.query<{ environment: string }>('select environment from public.deployment_settings where id');
    expect(rows[0]?.environment, "the Batch 3 journey needs the 'test' deployment environment").toBe('test');
  });
  const admin = createClient(supabaseUrl!, secretKey!, { auth: noPersist });
  for (const user of Object.values(USERS)) {
    const { error } = await admin.auth.admin.createUser({ id: user.id, email: user.email, password: fixturePassword!, email_confirm: true });
    if (error && !/already/i.test(error.message)) throw new Error(`could not create ${user.email}: ${error.message}`);
  }
  await db(async (client) => {
    const { rows } = await client.query('select 1 from public.legal_entities where code = $1', [ENTITY_CODE]);
    if (rows.length === 0) {
      await client.query('begin');
      try {
        await client.query(readFileSync(fixtureFile, 'utf8'));
        await client.query('commit');
      } catch (error) {
        await client.query('rollback');
        throw error;
      }
    }
    await client.query('delete from auth.mfa_factors where user_id = any($1::uuid[])', [Object.values(USERS).map((u) => u.id)]);
    const { rows: w } = await client.query<{ referral: boolean; items: boolean }>('select referral_drafts as referral, service_items_enabled as items from public.workflow_settings where id');
    const { rows: b } = await client.query<{ on: boolean }>('select real_booking_enabled as "on" from public.booking_settings where id');
    saved = { referral: w[0]!.referral, items: w[0]!.items, realBooking: b[0]!.on };
  });
  await setSwitches({ referral: true, items: true, realBooking: true }, 'referral drafts, service items and the local real-Deal gate on for the run');
}

async function runPurchaseUser(tag: string): Promise<{ id: string; email: string }> {
  const email = `b3-referral.purchase.${tag}@example.test`;
  const admin = createClient(supabaseUrl!, secretKey!, { auth: noPersist });
  const created = await admin.auth.admin.createUser({ email, password: fixturePassword!, email_confirm: true });
  if (created.error) throw new Error(`could not create ${email}: ${created.error.message}`);
  const id = created.data.user!.id;
  await db(async (client) => {
    await client.query(`insert into public.staff_profiles (user_id, display_name, work_email, status, activated_at) values ($1, $2, $3, 'active', now())`, [id, `Synthetic Purchase ${tag}`, email]);
    await client.query(
      `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
       select $1, b.legal_entity_id, b.id, 'purchase', 'active' from public.branches b where b.legal_entity_id = $2 and b.code = $3`,
      [id, ENTITY_ID, BRANCH_CODE],
    );
  });
  return { id, email };
}

/** Bitrix stand-in: a Won Deal in the draft's branch, as the sync stores it (no Lead behind it). */
async function bitrixWonDeal(sourceDealId: number, title: string): Promise<string> {
  const admin = createClient(supabaseUrl!, secretKey!, { auth: noPersist });
  const recorded = await admin.rpc('integration_record_bitrix_event', { p_member_id: PORTAL, p_event_type: 'ONCRMDEALADD', p_deal_id: sourceDealId, p_source_ts: Math.floor(Date.now() / 1000) });
  if (recorded.error) throw new Error(`inbox ONCRMDEALADD: ${recorded.error.message}`);
  const inboxId = (recorded.data as { inboxId: string }).inboxId;
  return db(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id, is_synthetic,
         source_system, source_portal, source_deal_id, source_stage_id, source_category_id, source_created_at, source_modified_at,
         last_synced_at, last_verified_at, intake_inbox_id, source_assigned_by_id)
       select b.legal_entity_id, b.id, 'BX-' || $1::bigint, $2, $3, false,
         'bitrix', $4, $1, 'UC_AD0SLH', 0, now(), now(), now(), now(), $5, 9001
       from public.branches b where b.legal_entity_id = $6 and b.code = $7 returning id`,
      [sourceDealId, title, USERS.sales.id, PORTAL, inboxId, ENTITY_ID, BRANCH_CODE],
    );
    expect(rows, `synthetic Bitrix Deal BX-${sourceDealId}`).toHaveLength(1);
    return rows[0]!.id;
  });
}

async function signInAndEnrol(context: BrowserContext, email: string): Promise<Page> {
  const page = await context.newPage();
  await signInViaUi(page, email, fixturePassword!);
  await enrolTotpViaUi(page);
  await expect(page).toHaveURL(/\/app$/);
  return page;
}

/** Declutter (contract section 2): a hidden address shows the "Page not found" screen and never sends to sign-in. */
async function expectNotFound(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
  await expect(page, path).not.toHaveURL(/\/sign-in/);
}

/** No menu link to Quotations or Itineraries (by name or by address). */
async function expectNoReferralMenu(page: Page) {
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Quotations' })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Itineraries' })).toHaveCount(0);
  await expect(nav.locator('a[href^="/app/quotations"], a[href^="/app/itineraries"]')).toHaveCount(0);
}

/** The referral, quotation and itinerary addresses a person used to open (synthetic ids; the gate answers before any read). */
const REFERRAL_ADDRESSES = [
  '/app/quotations',
  '/app/quotations?filter=closed_drafts&scope=all',
  '/app/quotations/new',
  `/app/quotations/drafts/${randomUUID()}`,
  `/app/quotations/drafts/${randomUUID()}?tab=link`,
  `/app/quotations/${randomUUID()}`,
  '/app/itineraries',
] as const;

test.describe('Batch 3 referral journey, referral hidden (real local stack)', () => {
  test.skip(!configured, 'Real local Supabase stack not configured (LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, Supabase URL and secret key).');
  test.describe.configure({ mode: 'serial' });

  test.afterAll(async () => {
    if (!configured || !saved) return;
    await setSwitches(saved, 'restore the switches after the run');
  });

  test('referral addresses cannot be opened (switch on or off) → a Won Deal starts an empty booking; no referral draft on the Deal; Purchase sees nothing', async ({ browser }, testInfo) => {
    test.setTimeout(600_000);
    mkdirSync(shotDir, { recursive: true });
    const tag = String(Date.now()).slice(-8);
    const csp = cspRecorder();
    const sourceDealId = 710_000_000 + Number(tag.slice(-6)) * 10;
    const fixtureFile = join(testInfo.project.testDir, '..', '..', 'supabase', 'fixtures', 'journeys', 'accounts_journey.sql');

    await test.step('fixture: synthetic entity and users; referral drafts on for the run (audited reason)', async () => loadFixture(fixtureFile));

    const salesContext = await csp.track(browser, 'sales');
    const sales = await signInAndEnrol(salesContext, USERS.sales.email);

    await test.step('Sales menu: no Quotations or Itineraries link', async () => expectNoReferralMenu(sales));

    await test.step('referral drafts switch On: every referral, quotation and itinerary address answers "Page not found"', async () => {
      for (const path of REFERRAL_ADDRESSES) await expectNotFound(sales, path);
      await sales.screenshot({ path: `${shotDir}/01-not-found.png`, fullPage: true });
    });

    await test.step('referral drafts switch Off: still "Page not found" (the hidden area does not depend on the switch)', async () => {
      await setSwitches({ referral: false }, 'referral drafts off to check the hidden area with the switch off');
      try {
        for (const path of ['/app/quotations', '/app/quotations/new']) await expectNotFound(sales, path);
      } finally {
        await setSwitches({ referral: true }, 'referral drafts on again for the rest of the run');
      }
    });

    const dealId = await test.step('Bitrix stand-in: a Won Deal arrives in the branch (no Lead, no referral draft)', async () => bitrixWonDeal(sourceDealId, `Synthetic Kerala couple ${tag}`));

    await test.step('Deal page: Documents (also under ?tab=quotations) has no referral drafts part', async () => {
      for (const tab of ['documents', 'quotations']) {
        await sales.goto(`/app/deals/${dealId}?tab=${tab}`);
        // Not vacuous: the Deal is open and the Documents tab is the current one.
        await expect(sales.locator('main')).toContainText(`BX-${sourceDealId}`);
        await expect(sales.getByRole('navigation', { name: 'Deal sections' }).getByRole('link', { name: 'Documents' })).toHaveAttribute('aria-current', 'page');
        await expect(sales.getByRole('region', { name: 'Referral drafts for this deal' })).toHaveCount(0);
        await expect(sales.locator('main')).not.toContainText('Referral draft');
        await expect(sales.locator('main a[href^="/app/quotations"]')).toHaveCount(0);
      }
    });

    await test.step('Deal page: "Start booking" opens step 1 of an empty booking', async () => {
      await sales.goto(`/app/deals/${dealId}`);
      const startBooking = sales.getByRole('button', { name: 'Start booking', exact: true });
      await expect(startBooking).toHaveCount(1);
      await expect(sales.getByRole('button', { name: 'Start booking from this quotation' })).toHaveCount(0);
      await startBooking.click();
      await expect(sales).toHaveURL(new RegExp(`/app/deals/${dealId}/book/travellers(#customer|\\?at=customer)?$`), { timeout: 60_000 });
      // Nothing came from a quotation: the customer card starts empty.
      await expect(sales.locator('main').getByLabel('Name', { exact: true })).toHaveValue('');
      await expect.poll(() => db(async (client) => (await client.query<{ n: string }>(
        `select count(*)::text as n from public.booking_versions where deal_id = $1 and status = 'draft'`, [dealId])).rows[0]!.n), { timeout: 30_000 }).toBe('1');
      await sales.screenshot({ path: `${shotDir}/02-booking-started.png`, fullPage: true });
    });

    await test.step('no quotation is linked to the Deal', async () => {
      const quotations = await db(async (client) => (await client.query<{ n: string }>(
        'select count(*)::text as n from public.quotations where deal_id = $1 or linked_deal_id = $1', [dealId])).rows[0]!.n);
      expect(quotations).toBe('0');
    });

    const purchase = await runPurchaseUser(tag);
    const purchaseContext = await csp.track(browser, 'purchase');
    const buyer = await signInAndEnrol(purchaseContext, purchase.email);
    await test.step('Purchase: no menu link; the referral and quotation addresses answer "Page not found"', async () => {
      await expectNoReferralMenu(buyer);
      for (const path of REFERRAL_ADDRESSES) await expectNotFound(buyer, path);
    });

    expect(csp.violations, 'no CSP violations on the screens walked').toEqual([]);
    await Promise.all([salesContext.close(), purchaseContext.close()]);
  });
});
