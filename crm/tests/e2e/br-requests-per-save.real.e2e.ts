import { type Browser, expect, type Page, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { enrolTotpViaUi, signInViaUi } from '../helpers/browser-journey';
import {
  addHotel,
  attachProof,
  configured,
  dataApiCalls,
  db,
  ENTITY_ID,
  fillCustomer,
  footerSettled,
  footerText,
  gotoStep,
  loadFixture,
  nameRow,
  newDeal,
  newSalesContext,
  Recorder,
  requestedBrFile,
  requestSummary,
  restoreSwitch,
  saveActiveRecorder,
  sleep,
  startBooking,
  storedDestination,
  until,
  watchRequests,
  watchSaveStates,
} from './booking-reliability-support';

/**
 * Booking reliability fix batch 1, item B1-6 (BR-10, BR-11): one re-render
 * per save, no menu-link re-fetch storm. The M0 counters (addendum 2,
 * br-m0-measure.real.e2e.ts) as assertions, with the lead's decision
 * BOOK_SAVE_REFRESH_MODE = 'server' (refresh() in the action, no
 * router.refresh(), no revalidatePath on a draft save, menu prefetch on).
 * REAL local Supabase stack, production build. Fails on main (1 POST + 1 GET
 * + 10 to 12 prefetches, booking_form_get 3 per save) and passes once slices
 * S4 and S3 are merged.
 *
 * Per save, from the action until 4 s after the screen settled:
 *   - passenger autosave and hotel drawer save: 1 action POST, 0 page GETs,
 *     0 prefetches; booking_form_get at most 2;
 *   - ID-proof attach: its 2 action POSTs (start and finish), 0 page GETs,
 *     0 prefetches;
 *   - no menu count is read again (speed work, 1 January 2027): a draft save
 *     changes none of them. Sales has no menu count, so a branch Manager who
 *     may edit the draft makes the same passenger saves in the second part:
 *     manager_approvals_kept at least 1 when the page loads, 0 per save;
 *   - the next save of another card succeeds (the new row version reached
 *     the form);
 *   - the Deal page opened by its link shows the new hotel, and one load of
 *     that page reads booking_panel once;
 *   - a menu link still shows its loading state at once.
 *
 * Synthetic data only. Runs when targeted.yml names this file (JOURNEY_FILES)
 * or BR_JOURNEYS=1; ci.yml skips it.
 */

const FILE = 'br-requests-per-save.real.e2e.ts';
const requested = requestedBrFile(FILE);
const FUNCTIONS = ['booking_form_get', 'booking_panel', 'intake_checklist', 'my_work_counts', 'manager_approvals_kept'] as const;

/** A Manager of the fixture branch with read access to its Deals, as the branch Managers have; made by this file only. */
const MANAGER = { id: 'a0000000-0000-4000-8000-0000000001f4', email: 'manager.fin@example.test', name: 'Synthetic Manager Finance' } as const;
const GRANTED_BY = 'a0000000-0000-4000-8000-000000000101';
const GRANT_REASON = 'SYNTHETIC FIXTURE: branch read scope for the requests per save journey';

/** SYNTHETIC FIXTURE STEP: the Manager's sign-in, profile, membership in the Deal's branch and read grant. */
async function prepareManager(dealId: string): Promise<void> {
  const admin = createClient((process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL)!, process.env.SUPABASE_SECRET_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { error } = await admin.auth.admin.createUser({ id: MANAGER.id, email: MANAGER.email, password: process.env.LOCAL_FIXTURE_PASSWORD!, email_confirm: true });
  if (error && !/already/i.test(error.message)) throw new Error(`could not create ${MANAGER.email}: ${error.message}`);
  await db(async (client) => {
    await client.query(
      `insert into public.staff_profiles (user_id, display_name, work_email, status, activated_at)
       values ($1, $2, $3, 'active', now()) on conflict (user_id) do nothing`,
      [MANAGER.id, MANAGER.name, MANAGER.email],
    );
    await client.query(
      `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
       select $1, d.legal_entity_id, d.branch_id, 'manager', 'active' from public.deals d
       where d.id = $2 and d.legal_entity_id = $3
       on conflict (user_id, branch_id, role_code) do update set status = 'active', deactivated_at = null`,
      [MANAGER.id, dealId, ENTITY_ID],
    );
    await client.query(
      `insert into public.access_grants (user_id, permission_code, legal_entity_id, branch_id, reason, granted_by, starts_at)
       select $1, 'deal.read', d.legal_entity_id, d.branch_id, $3, $4, now() - interval '1 hour' from public.deals d where d.id = $2`,
      [MANAGER.id, dealId, GRANT_REASON, GRANTED_BY],
    );
    // A fresh sign-in enrols a new authenticator.
    await client.query('delete from auth.mfa_factors where user_id = $1', [MANAGER.id]);
  });
}

/** Ends what prepareManager gave: the read grant and the Manager membership (a repeat run makes it active again). */
async function endManagerAccess(): Promise<void> {
  await db(async (client) => {
    await client.query('update public.access_grants set revoked_at = now(), revoked_by = $2, revocation_reason = $3 where user_id = $1 and reason = $3 and revoked_at is null', [MANAGER.id, GRANTED_BY, GRANT_REASON]);
    await client.query(`update public.memberships set status = 'inactive', deactivated_at = now() where user_id = $1 and role_code = 'manager' and status = 'active'`, [MANAGER.id]);
  });
}

async function newManagerPage(browser: Browser, rec: Recorder): Promise<Page> {
  const context = await browser.newContext();
  await watchSaveStates(context);
  const page = await context.newPage();
  await signInViaUi(page, MANAGER.email, process.env.LOCAL_FIXTURE_PASSWORD!);
  await enrolTotpViaUi(page);
  await expect(page).toHaveURL(/\/app$/, { timeout: 30_000 });
  rec.attach(page, 'manager');
  return page;
}

test.use({ trace: 'retain-on-failure', screenshot: 'on', video: 'off', actionTimeout: 20_000, navigationTimeout: 45_000 });

test.describe('B1-6: requests per Book now save (fix batch 1) @br', () => {
  test.skip(!requested, 'Fix batch 1 journey: runs when targeted.yml names this file (JOURNEY_FILES) or BR_JOURNEYS=1.');
  test.skip(requested && !configured, 'Real local Supabase stack not configured.');

  test.afterEach(saveActiveRecorder);
  test.afterAll(async () => {
    if (!requested || !configured) return;
    await endManagerAccess();
    await restoreSwitch(FILE);
  });

  test('passenger autosave, ID-proof attach and hotel save: 1 POST each (2 for the attach), 0 extra GETs @br', async ({ browser }, testInfo) => {
    test.setTimeout(12 * 60_000);
    const rec = new Recorder('br-requests-per-save', testInfo);
    await loadFixture(testInfo);
    const deal = await newDeal(String(Date.now()).slice(-8), 'Synthetic requests per save');
    const { context, page } = await newSalesContext(browser, rec, 'sales');
    const main = page.locator('main');
    const seen = watchRequests(page);
    const perSave: Array<Record<string, unknown>> = [];

    const measure = async (label: string, act: () => Promise<void>, on: { page: Page; seen: typeof seen } = { page, seen }) => {
      await sleep(2_500);
      const from = on.seen.length;
      const before = await dataApiCalls(FUNCTIONS);
      await act();
      await footerSettled(on.page).catch(() => undefined);
      await sleep(4_000);
      const after = await dataApiCalls(FUNCTIONS);
      const row = { save: label, ...requestSummary(on.seen.slice(from)), dataApiCalls: Object.fromEntries(FUNCTIONS.map((f) => [f, after[f]! - (before[f] ?? 0)])) };
      perSave.push(row);
      rec.facts.perSave = perSave;
      return row;
    };

    await startBooking(rec, page, deal.id);
    await fillCustomer(rec, page, { adults: '2', children: '0', infants: '0' });
    await footerSettled(page);

    for (const [n, name] of [
      [1, 'Synthetic Count Adult One'],
      [2, 'Synthetic Count Adult Two'],
    ] as const) {
      const r = await measure(`passenger autosave ${n}`, () => nameRow(rec, page, n, name, deal.id, n));
      expect.soft(r.serverActionPosts, `${r.save}: action POSTs`).toBe(1);
      expect.soft(r.pageGets, `${r.save}: page GETs`).toBe(0);
      expect.soft(r.prefetchGets, `${r.save}: menu prefetches`).toBe(0);
      expect.soft(r.dataApiCalls.booking_form_get, `${r.save}: booking_form_get`).toBeLessThanOrEqual(2);
      expect.soft(r.dataApiCalls.my_work_counts, `${r.save}: menu counts`).toBe(0);
    }

    const proof = await measure('ID-proof attach', () => attachProof(rec, page, 'Synthetic Count Adult One', 'count', false));
    expect.soft(proof.serverActionPosts, 'ID-proof attach: action POSTs (start and finish)').toBeLessThanOrEqual(2);
    expect.soft(proof.pageGets, 'ID-proof attach: page GETs').toBe(0);
    expect.soft(proof.prefetchGets, 'ID-proof attach: menu prefetches').toBe(0);

    await gotoStep(rec, page, /Trip and services/, /\/book\/stay/, 'step 1 → step 2');
    await main.getByRole('group', { name: 'Choose services' }).getByRole('button', { name: /Hotels/ }).click();
    await footerSettled(page).catch(() => undefined);
    const hotel = await measure('hotel drawer save', () => addHotel(page, 'Synthetic Count Hotel', '7000', { chooseHotels: false }));
    expect.soft(hotel.serverActionPosts, 'hotel save: action POSTs').toBe(1);
    expect.soft(hotel.pageGets, 'hotel save: page GETs').toBe(0);
    expect.soft(hotel.prefetchGets, 'hotel save: menu prefetches (no revalidatePath on a draft save)').toBe(0);
    expect.soft(hotel.dataApiCalls.booking_form_get, 'hotel save: booking_form_get').toBeLessThanOrEqual(2);
    expect.soft(hotel.dataApiCalls.my_work_counts, 'hotel save: menu counts').toBe(0);

    await gotoStep(rec, page, /Customer and passengers/, /\/book\/travellers/, 'step 2 → step 1');
    const dest = main.getByLabel('Destination', { exact: true });
    await dest.fill('Jodhpur after counted saves');
    await until(async () => (await storedDestination(deal.id)) === 'Jodhpur after counted saves', 30_000, 'next save of another card stored');
    await footerSettled(page);
    expect(await footerText(page), 'the next save succeeded (row version reached the form)').toMatch(/All changes saved/);
    await expect(main.getByRole('alert')).toHaveCount(0);

    const beforeDealPage = await dataApiCalls(FUNCTIONS);
    const link = page.locator(`a[href="/app/deals/${deal.id}"]`).first();
    if ((await link.count()) > 0) await link.click();
    else await page.goto(`/app/deals/${deal.id}`);
    await expect(page).toHaveURL(new RegExp(`/app/deals/${deal.id}$`), { timeout: 30_000 });
    await expect(main, 'the Deal page shows the new hotel').toContainText('Synthetic Count Hotel', { timeout: 30_000 });
    // Recorded, not asserted (a live refresh may fall in the window). The assertion is below, without a browser page.
    const afterDealPage = await dataApiCalls(FUNCTIONS);
    rec.facts.dealPageOpen = Object.fromEntries(FUNCTIONS.map((f) => [f, afterDealPage[f]! - (beforeDealPage[f] ?? 0)]));

    const menu = page.locator('nav a[href="/app/deals"]').first();
    const started = Date.now();
    await menu.click();
    let busyAtMs: number | null = null;
    for (let i = 0; i < 60 && busyAtMs === null; i += 1) {
      if ((await page.locator('main [aria-busy="true"], main [role="status"]:has-text("Loading")').count().catch(() => 0)) > 0) busyAtMs = Date.now() - started;
      else if (/\/app\/deals$/.test(page.url()) && (await main.getByRole('heading').count().catch(() => 0)) > 0) break;
      await sleep(50);
    }
    await expect(page).toHaveURL(/\/app\/deals$/, { timeout: 30_000 });
    rec.facts.menuLink = { loadingStateAtMs: busyAtMs };
    expect.soft(busyAtMs, 'a menu link still shows its loading state at once').not.toBeNull();

    // One load of the Deal page reads booking_panel once. The page is asked for with the same sign-in but without a
    // browser page, so its live refresh (a script of the page) cannot run; the only open tab shows the Deals list.
    await sleep(4_000);
    const beforeLoad = await dataApiCalls(FUNCTIONS);
    const answer = await context.request.get(new URL(`/app/deals/${deal.id}`, page.url()).href);
    expect(answer.status(), 'the Deal page answers').toBe(200);
    expect(await answer.text(), 'the Deal page was rendered in full').toContain('Synthetic Count Hotel');
    await sleep(2_000);
    const afterLoad = await dataApiCalls(FUNCTIONS);
    rec.facts.dealPageLoad = Object.fromEntries(FUNCTIONS.map((f) => [f, afterLoad[f]! - (beforeLoad[f] ?? 0)]));
    expect(afterLoad.booking_panel! - (beforeLoad.booking_panel ?? 0), 'booking_panel reads in one Deal page load').toBe(1);

    // The same passenger saves as a branch Manager, whose menu has a count (Approvals).
    const other = await newDeal(String(Date.now()).slice(-8), 'Synthetic requests per save, Manager');
    await startBooking(rec, page, other.id);
    await fillCustomer(rec, page, { adults: '2', children: '0', infants: '0' });
    await footerSettled(page);
    await context.close();
    await prepareManager(other.id);
    const managerPage = await newManagerPage(browser, rec);
    const manager = { page: managerPage, seen: watchRequests(managerPage) };
    const opened = await measure(
      'Manager opens the booking',
      async () => {
        await managerPage.goto(`/app/deals/${other.id}/book/travellers`);
        await expect(managerPage.locator('main').getByLabel('Passenger 1 full name')).toBeVisible({ timeout: 30_000 });
      },
      manager,
    );
    expect(opened.dataApiCalls.manager_approvals_kept, 'a normal page load reads the Manager menu count').toBeGreaterThanOrEqual(1);
    for (const [n, name] of [
      [1, 'Synthetic Manager Adult One'],
      [2, 'Synthetic Manager Adult Two'],
    ] as const) {
      const r = await measure(`Manager passenger autosave ${n}`, () => nameRow(rec, managerPage, n, name, other.id, n), manager);
      expect.soft(r.serverActionPosts, `${r.save}: action POSTs`).toBe(1);
      expect.soft(r.pageGets, `${r.save}: page GETs`).toBe(0);
      // Only a render reads the checklist: the save did render the page again, without the count.
      expect.soft(r.dataApiCalls.intake_checklist, `${r.save}: the form was rendered again`).toBeGreaterThanOrEqual(1);
      expect.soft(r.dataApiCalls.manager_approvals_kept, `${r.save}: Manager menu count`).toBe(0);
    }

    await rec.save();
    await managerPage.context().close();
  });
});
