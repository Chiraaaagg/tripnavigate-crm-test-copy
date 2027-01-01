import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { cspRecorder, enrolTotpViaUi, signInViaUi, withDb } from '../helpers/browser-journey';
import { isLoopbackDatabaseUrl, isLoopbackUrl } from '../helpers/test-env.mjs';

/**
 * Staff walkthrough on the PRODUCTION build (playwright.real.config.ts,
 * project real-journey: `next start`, so the strict nonce policy applies to
 * scripts and styles) against a REAL local Supabase stack. Never against a
 * hosted database.
 *
 *   1. Switch staff_walkthrough On (synthetic run switch, restored after).
 *   2. A Sales user signs in: the shared tour starts by itself on Home, the
 *      highlight moves (framer-motion through the CSSOM) and Done stores
 *      'done' for that person only.
 *   3. On Deals the Sales tour starts; "Skip tour" stores 'skipped'.
 *   4. Nothing left to show: the sign-in remembers it in one small cookie
 *      (plan 5.3; HttpOnly, SameSite=Lax, only 'none' and a one-way tag), so
 *      later pages make no walkthrough read. A reload shows neither tour
 *      again; "Show me around" reads the steps when pressed and replays.
 *   5. Zero Content Security Policy violations throughout.
 *   6. Switch Off: no tour. For this sign-in (remembered 'none'), "Show me
 *      around" finds the switch Off when pressed, shows nothing and goes away;
 *      after that the sign-in remembers 'off': no link, no read.
 *
 * Fixture (synthetic, local only): the Accounts-journey entity and its Sales
 * user (accounts_journey.sql) and one plain synthetic Deal owned by Sales
 * (tagged, not restored). The person's walkthrough rows are cleared first. Skips without a real stack; fails (never skips) when REQUIRE_REAL_STACK=1.
 */

const fixturePassword = process.env.LOCAL_FIXTURE_PASSWORD;
const databaseUrl = process.env.TEST_DATABASE_URL;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const secretKey = process.env.SUPABASE_SECRET_KEY;
const configured = Boolean(fixturePassword && databaseUrl && supabaseUrl && secretKey);

if (process.env.REQUIRE_REAL_STACK === '1' && !configured) {
  throw new Error('REQUIRE_REAL_STACK=1 but LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, the Supabase URL or the secret key is missing: the walkthrough journey must run, not skip.');
}
if (configured && (!isLoopbackUrl(supabaseUrl) || !isLoopbackDatabaseUrl(databaseUrl))) {
  throw new Error('The walkthrough journey runs only against a loopback Supabase stack and database.');
}

const ENTITY_ID = 'e0000000-0000-4000-8000-0000000000f0';
const ENTITY_CODE = 'SYNTHETIC_FIN';
const SALES_BRANCH = 'b0000000-0000-4000-8000-0000000000f2';
const SALES = { id: 'a0000000-0000-4000-8000-000000000103', email: 'sales.fin@example.test' } as const;
const noPersist = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } as const;
const db = <T>(fn: Parameters<typeof withDb<T>>[1]) => withDb(databaseUrl!, fn);

async function loadFixture(fixtureFile: string) {
  await db(async (client) => {
    const { rows } = await client.query<{ environment: string }>('select environment from public.deployment_settings where id');
    expect(rows[0]?.environment, "the walkthrough journey needs the 'test' deployment environment").toBe('test');
  });
  const admin = createClient(supabaseUrl!, secretKey!, { auth: noPersist });
  const { error } = await admin.auth.admin.createUser({ id: SALES.id, email: SALES.email, password: fixturePassword!, email_confirm: true });
  if (error && !/already/i.test(error.message)) throw new Error(`could not create ${SALES.email}: ${error.message}`);
  await db(async (client) => {
    const { rows } = await client.query('select 1 from public.legal_entities where code = $1', [ENTITY_CODE]);
    if (rows.length === 0) {
      await client.query('begin');
      try {
        await client.query(readFileSync(fixtureFile, 'utf8'));
        await client.query('commit');
      } catch (e) {
        await client.query('rollback');
        throw e;
      }
    }
    await client.query('delete from auth.mfa_factors where user_id = $1', [SALES.id]);
    await client.query('delete from public.staff_walkthrough_state where user_id = $1', [SALES.id]);
  });
}

/** One plain synthetic Deal owned by Sales, so the Deals list (and its tour targets) shows. */
async function insertDeal(tag: string) {
  await db((client) =>
    client.query(`insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id) values ($1, $2, $3, $4, $5)`, [
      ENTITY_ID,
      SALES_BRANCH,
      `SYN-WT-${tag}`,
      `Synthetic walkthrough trip ${tag}`,
      SALES.id,
    ]),
  );
}

async function readSwitch(): Promise<boolean> {
  return db(async (client) => (await client.query<{ on: boolean }>('select staff_walkthrough as on from public.workflow_settings where id')).rows[0]!.on);
}

async function setSwitch(on: boolean) {
  await db(async (client) => {
    await client.query('begin');
    try {
      await client.query(`select set_config('tripnavigate.change_reason', 'walkthrough.real.e2e.ts: synthetic switch for the run', true)`);
      await client.query('update public.workflow_settings set staff_walkthrough = $1 where id', [on]);
      await client.query('commit');
    } catch (e) {
      await client.query('rollback');
      throw e;
    }
  });
}

async function stateOf(tourKey: string): Promise<string | null> {
  return db(async (client) => {
    const { rows } = await client.query<{ state: string }>('select state from public.staff_walkthrough_state where user_id = $1 and tour_key = $2', [SALES.id, tourKey]);
    return rows[0]?.state ?? null;
  });
}

async function signInAndEnrol(context: BrowserContext, email: string): Promise<Page> {
  const page = await context.newPage();
  await signInViaUi(page, email, fixturePassword!);
  await enrolTotpViaUi(page);
  await expect(page).toHaveURL(/\/app$/);
  return page;
}

const card = (p: Page) => p.getByRole('dialog');

/** The walkthrough's remembered "nothing to show" (src/modules/walkthrough/server/quiet.ts). */
async function quietCookie(p: Page) {
  return (await p.context().cookies()).find((c) => c.name === 'tn_walkthrough');
}

test.describe('Staff walkthrough (real local stack, production build)', () => {
  test.skip(!configured, 'Real local Supabase stack not configured (LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, Supabase URL and secret key).');
  test.describe.configure({ mode: 'serial' });

  test('shared tour on Home, Sales tour on Deals, marks stored, replay, zero CSP violations; switch Off hides it all', async ({ browser }, testInfo) => {
    test.setTimeout(300_000);
    const csp = cspRecorder();
    const fixtureFile = join(testInfo.project.testDir, '..', '..', 'supabase', 'fixtures', 'journeys', 'accounts_journey.sql');
    const before = await readSwitch().catch(() => false);
    await loadFixture(fixtureFile);
    await insertDeal(String(Date.now()).slice(-8));
    await setSwitch(true);
    try {
      const sales = await signInAndEnrol(await csp.track(browser, 'sales'), SALES.email);

      await test.step('Home: the shared tour starts by itself; Done stores done', async () => {
        await expect(card(sales)).toHaveAccessibleName('Welcome to TripNavigate', { timeout: 20_000 });
        await expect(card(sales).getByRole('button', { name: 'Next' })).toBeFocused();
        // Walk every card; the highlight is positioned by framer-motion under the production policy.
        for (let i = 0; i < 8; i += 1) {
          const doneButton = card(sales).getByRole('button', { name: 'Done' });
          if (await doneButton.count()) break;
          await card(sales).getByRole('button', { name: 'Next' }).click();
          await sales.waitForTimeout(400);
        }
        await card(sales).getByRole('button', { name: 'Done' }).click();
        await expect(card(sales)).toHaveCount(0);
        await expect.poll(() => stateOf('everyone'), { timeout: 15_000 }).toBe('done');
      });

      await test.step('Deals: the Sales tour starts; "Skip tour" stores skipped', async () => {
        // The shared tour is done, but the Sales tour is still due: nothing is remembered yet.
        expect(await quietCookie(sales)).toBeUndefined();
        await sales.goto('/app/deals');
        await expect(card(sales)).toBeVisible({ timeout: 20_000 });
        await card(sales).getByRole('button', { name: 'Skip tour' }).click();
        await expect(card(sales)).toHaveCount(0);
        await expect.poll(() => stateOf('sales'), { timeout: 15_000 }).toBe('skipped');
      });

      await test.step('nothing left to show: remembered for this sign-in in one small cookie without personal data', async () => {
        await expect.poll(async () => (await quietCookie(sales))?.value ?? '', { timeout: 15_000 }).toMatch(/^none\.[A-Za-z0-9_-]{22}$/);
        const cookie = (await quietCookie(sales))!;
        expect(cookie.httpOnly).toBe(true);
        expect(cookie.sameSite).toBe('Lax');
        expect(cookie.path).toBe('/');
        // A browser-session cookie: no expiry date.
        expect(cookie.expires).toBe(-1);
        for (const personal of [SALES.id, SALES.email, 'sales']) expect(cookie.value).not.toContain(personal);
      });

      await test.step('a reload shows neither tour again; "Show me around" replays the tour of this page', async () => {
        await sales.goto('/app');
        await sales.waitForTimeout(2_000);
        await expect(card(sales)).toHaveCount(0);
        await sales.goto('/app/deals');
        await sales.waitForTimeout(2_000);
        await expect(card(sales)).toHaveCount(0);
        await sales.locator('[data-tour="account-menu"]').click();
        await sales.getByRole('link', { name: 'Show me around' }).first().click();
        await expect(card(sales)).toBeVisible({ timeout: 10_000 });
        await sales.keyboard.press('Escape');
        await expect(card(sales)).toHaveCount(0);
        // A replay put off with Escape stores nothing: still skipped.
        await sales.waitForTimeout(1_000);
        expect(await stateOf('sales')).toBe('skipped');
      });

      await test.step('switch Off: no tour; "Show me around" finds it Off when pressed and goes; then no link at all', async () => {
        await setSwitch(false);
        await db((client) => client.query('delete from public.staff_walkthrough_state where user_id = $1', [SALES.id]));
        await sales.goto('/app');
        await sales.waitForTimeout(2_000);
        await expect(card(sales)).toHaveCount(0);
        // This sign-in still remembers 'none' (no read was made), so the link is offered once more.
        await sales.locator('[data-tour="account-menu"]').click();
        await sales.getByRole('link', { name: 'Show me around' }).first().click();
        await sales.waitForTimeout(2_000);
        await expect(card(sales)).toHaveCount(0);
        // The read on press answered Off: remembered as 'off', the link is gone.
        await expect.poll(async () => (await quietCookie(sales))?.value ?? '', { timeout: 15_000 }).toMatch(/^off\.[A-Za-z0-9_-]{22}$/);
        await sales.locator('[data-tour="account-menu"]').click();
        await expect(sales.getByRole('link', { name: 'Show me around' })).toHaveCount(0);
        await sales.goto('/app');
        await sales.waitForTimeout(1_000);
        await expect(card(sales)).toHaveCount(0);
        await sales.locator('[data-tour="account-menu"]').click();
        await expect(sales.getByRole('link', { name: 'Show me around' })).toHaveCount(0);
        // Nothing was stored while Off.
        expect(await stateOf('everyone')).toBeNull();
      });

      expect(csp.violations).toEqual([]);
    } finally {
      await setSwitch(before);
    }
  });

  test('switch Off: the remembered "off" never draws the page again on a refresh (typed text, focus and the frame survive)', async ({ browser }, testInfo) => {
    // Re-review P1-R1: the frame's component tree must be the same with or without the cookie.
    test.setTimeout(240_000);
    const fixtureFile = join(testInfo.project.testDir, '..', '..', 'supabase', 'fixtures', 'journeys', 'accounts_journey.sql');
    const before = await readSwitch().catch(() => false);
    await loadFixture(fixtureFile);
    const tag = String(Date.now()).slice(-8);
    await insertDeal(tag);
    await setSwitch(false);
    try {
      const sales = await signInAndEnrol(await browser.newContext(), SALES.email);
      await sales.goto('/app/deals');
      // The first read answered Off: the sign-in remembers it.
      await expect.poll(async () => (await quietCookie(sales))?.value ?? '', { timeout: 15_000 }).toMatch(/^off\.[A-Za-z0-9_-]{22}$/);
      // Mark the frame's own element: a remount would replace it.
      await sales.locator('[data-tour="account-menu"]').first().evaluate((el) => {
        (el as HTMLElement & { __walkthroughMarker?: number }).__walkthroughMarker = 1;
      });
      const search = sales.locator('[data-tour="deals-search"] input[type="search"]');
      await search.click();
      await search.fill('Synthetic typed text');
      await expect(search).toBeFocused();
      // A frame refresh (router.refresh from the live list) after the cookie landed: change the synthetic Deal.
      const refreshed = sales.waitForResponse((r) => new URL(r.url()).pathname === '/app/deals' && r.request().headers()['rsc'] === '1' && r.ok(), { timeout: 60_000 });
      await db((client) => client.query('update public.deals set title = $1 where reference = $2', [`Synthetic walkthrough trip ${tag} (changed)`, `SYN-WT-${tag}`]));
      await refreshed;
      await sales.waitForLoadState('networkidle');
      await expect(search).toHaveValue('Synthetic typed text');
      await expect(search).toBeFocused();
      expect(await sales.locator('[data-tour="account-menu"]').first().evaluate((el) => (el as HTMLElement & { __walkthroughMarker?: number }).__walkthroughMarker)).toBe(1);
      await expect(card(sales)).toHaveCount(0);
    } finally {
      await setSwitch(before);
    }
  });
});
