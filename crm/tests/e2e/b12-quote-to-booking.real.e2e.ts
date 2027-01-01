import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { cspRecorder, enrolTotpViaUi, istToday, signInViaUi, withDb } from '../helpers/browser-journey';
import { isLoopbackDatabaseUrl, isLoopbackUrl } from '../helpers/test-env.mjs';

/**
 * B1.2 Phase E browser journey, declutter DC1 form (build contract section 8):
 * a Bitrix Lead becomes a booking WITHOUT a quotation, against a REAL local
 * Supabase stack served by the production build (playwright.real.config.ts,
 * project real-journey). The lead runs it; it is never run against a hosted
 * database. The file keeps its name because ci.yml lists it as a required
 * journey.
 *
 * Before the declutter the Sales owner typed a quotation from the Lead page
 * ("New quotation"), shared it, stored the customer's acceptance and started
 * the booking from it. Quotations are now a hidden area (owner, 3 December
 * 2026): the Lead page has no quotation action and every quotation address
 * answers "Page not found". So this journey proves what the contract names
 * for after the change:
 *
 *   - the Lead page offers no quotation action (also under the old
 *     `?tab=quotations` address) and the quotation addresses cannot be opened;
 *   - the Deal Sales made from the Lead arrives from Bitrix (a SQL stand-in,
 *     like b11-journey's fixtures) at "Won - Payment Received" with the
 *     Lead's Bitrix id; Sales presses "Start booking" on the Deal, which opens
 *     an EMPTY booking, and types every fact in the three Book now steps
 *     (customer and trip, contact confirmation, travellers with an ID proof
 *     per adult and the consent tick, a hotel, the per-person price, Bill To,
 *     the payment plan and the customer's written OK) and submits; one task
 *     per sold service appears and no quotation row exists;
 *   - a Purchase user sees no quotation address, no quotation action and no
 *     selling money on any Deal tab or in raw HTML.
 *
 * The old quotation rules stay covered by tests/db/b12-* and
 * tests/unit/b12-quotations*.test.ts.
 *
 * Fixture steps (synthetic, local only, never user-entered booking facts):
 * the synthetic finance entity and users of the Accounts journey, one run
 * Purchase user, a run Lead manifest, the Lead header and the Deal header as
 * the Bitrix sync would store them, and the service_items_enabled switch and
 * the local real-Deal booking gate (booking_settings.real_booking_enabled;
 * the Deal has the Bitrix shape) for the run, both restored afterwards.
 *
 * Skips without a real stack; fails (never skips) when REQUIRE_REAL_STACK=1.
 */

const fixturePassword = process.env.LOCAL_FIXTURE_PASSWORD;
const databaseUrl = process.env.TEST_DATABASE_URL;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const secretKey = process.env.SUPABASE_SECRET_KEY;
const configured = Boolean(fixturePassword && databaseUrl && supabaseUrl && secretKey);

if (process.env.REQUIRE_REAL_STACK === '1' && !configured) {
  throw new Error('REQUIRE_REAL_STACK=1 but LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, the Supabase URL or the secret key is missing: the B1.2 Lead to booking journey must run, not skip.');
}
if (configured && (!isLoopbackUrl(supabaseUrl) || !isLoopbackDatabaseUrl(databaseUrl))) {
  throw new Error('The B1.2 Lead to booking journey runs only against a loopback Supabase stack and database.');
}

const ENTITY_ID = 'e0000000-0000-4000-8000-0000000000f0';
const ENTITY_CODE = 'SYNTHETIC_FIN';
const BRANCH_CODE = 'FBR';
const PORTAL = 'SYNTHETIC_MEMBER_0001';
const SYNTHETIC_INTAKE_CONFIG = 'c0000000-0000-4000-8000-000000000001';
const USERS = {
  a: { id: 'a0000000-0000-4000-8000-000000000101', email: 'accounts.fin.a@example.test', name: 'Synthetic Accounts Finance A' },
  b: { id: 'a0000000-0000-4000-8000-000000000102', email: 'accounts.fin.b@example.test', name: 'Synthetic Accounts Finance B' },
  sales: { id: 'a0000000-0000-4000-8000-000000000103', email: 'sales.fin@example.test', name: 'Synthetic Sales Finance' },
} as const;
const shotDir = 'test-results/real-journey/b12-quote';
const noPersist = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } as const;
const db = <T>(fn: Parameters<typeof withDb<T>>[1]) => withDb(databaseUrl!, fn);

let switchWasOn: boolean | null = null;
let realBookingWasOn: boolean | null = null;
const manifestIds: string[] = [];

async function loadFixture(fixtureFile: string) {
  await db(async (client) => {
    const { rows } = await client.query<{ environment: string }>('select environment from public.deployment_settings where id');
    expect(rows[0]?.environment, "the B1.2 journey needs the 'test' deployment environment").toBe('test');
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
    const { rows: s } = await client.query<{ on: boolean }>('select service_items_enabled as "on" from public.workflow_settings where id');
    switchWasOn = s[0]!.on;
    await client.query(
      `select set_config('tripnavigate.change_reason', 'b12-quote-to-booking.real.e2e.ts: switch on for the run', false);
       update public.workflow_settings set service_items_enabled = true where id`,
    );
    // The linked Deal has the Bitrix (non-synthetic) shape, so the local stack's real-Deal booking gate is opened for the run.
    const { rows: r } = await client.query<{ on: boolean }>('select real_booking_enabled as "on" from public.booking_settings where id');
    realBookingWasOn = r[0]!.on;
    await client.query(
      `select set_config('tripnavigate.change_reason', 'b12-quote-to-booking.real.e2e.ts: local real-Deal booking gate on for the run', false);
       update public.booking_settings set real_booking_enabled = true where id`,
    );
  });
}

/** A Purchase user of the synthetic branch, for this run only. */
async function runPurchaseUser(tag: string): Promise<{ id: string; email: string }> {
  const email = `b12-quote.purchase.${tag}@example.test`;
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

/** The Bitrix inbox row the sync records for an event (service role, like the webhook). */
async function inboxRow(eventType: 'ONCRMLEADADD' | 'ONCRMDEALADD', sourceId: number): Promise<string> {
  const admin = createClient(supabaseUrl!, secretKey!, { auth: noPersist });
  const recorded = await admin.rpc('integration_record_bitrix_event', { p_member_id: PORTAL, p_event_type: eventType, p_deal_id: sourceId, p_source_ts: Math.floor(Date.now() / 1000) });
  if (recorded.error) throw new Error(`inbox ${eventType}: ${recorded.error.message}`);
  return (recorded.data as { inboxId: string }).inboxId;
}

/** Bitrix stand-in: the Lead header as integration_apply_bitrix_lead stores it (header only). */
async function bitrixLead(sourceLeadId: number, title: string): Promise<string> {
  const inboxId = await inboxRow('ONCRMLEADADD', sourceLeadId);
  return db(async (client) => {
    await client.query(
      `select public.integration_manifest_close(m.id, 'b12-quote-to-booking') from public.intake_manifests m
       where m.config_id = $1 and m.source_object = 'lead' and m.status = 'active'`,
      [SYNTHETIC_INTAKE_CONFIG],
    );
    const { rows: m } = await client.query<{ r: { manifestId: string } }>(
      `select public.integration_manifest_create($1, 'lead', 'WEBFORM', $2::date,
         $2::date::timestamp at time zone 'Asia/Kolkata', ($2::date::timestamp at time zone 'Asia/Kolkata') + interval '1 day',
         $3::bigint[], 'b12-quote-to-booking') as r`,
      [SYNTHETIC_INTAKE_CONFIG, istToday(), [sourceLeadId]],
    );
    const manifestId = m[0]!.r.manifestId;
    manifestIds.push(manifestId);
    const { rows } = await client.query<{ id: string }>(
      `insert into public.crm_leads (legal_entity_id, branch_id, reference, title, owner_user_id, source_portal, source_lead_id,
         source_status_id, source_id_code, source_created_at, source_modified_at, last_synced_at, last_verified_at, intake_inbox_id, manifest_id)
       select b.legal_entity_id, b.id, 'BXL-' || $1::bigint, $2, $3, $4, $1, 'NEW', 'WEBFORM', now(), now(), now(), now(), $5, $6
       from public.branches b where b.legal_entity_id = $7 and b.code = $8 returning id`,
      [sourceLeadId, title, USERS.sales.id, PORTAL, inboxId, manifestId, ENTITY_ID, BRANCH_CODE],
    );
    expect(rows, `synthetic Bitrix Lead BXL-${sourceLeadId}`).toHaveLength(1);
    return rows[0]!.id;
  });
}

/** Bitrix stand-in: the Deal Sales made from the Lead, stored at "Won - Payment Received" with the Lead's Bitrix id. */
async function bitrixDealFromLead(sourceDealId: number, sourceLeadId: number, title: string): Promise<string> {
  const inboxId = await inboxRow('ONCRMDEALADD', sourceDealId);
  return db(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id, is_synthetic,
         source_system, source_portal, source_deal_id, source_stage_id, source_category_id, source_created_at, source_modified_at,
         last_synced_at, last_verified_at, intake_inbox_id, source_assigned_by_id, source_lead_id)
       select b.legal_entity_id, b.id, 'BX-' || $1::bigint, $2, $3, false,
         'bitrix', $4, $1, 'UC_AD0SLH', 0, now(), now(), now(), now(), $5, 9001, $6
       from public.branches b where b.legal_entity_id = $7 and b.code = $8 returning id`,
      [sourceDealId, title, USERS.sales.id, PORTAL, inboxId, sourceLeadId, ENTITY_ID, BRANCH_CODE],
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

// Booking form (owner-approved preview, 22 October 2026; Book now v2): three steps on one screen; the cards
// save themselves and the footer only moves between steps.
const STEP_NAME = { travellers: 'Customer and passengers', stay: 'Trip and services', finish: 'Price and Bill To' } as const;
const goToStep = async (page: Page, next: string) => {
  await page.getByRole('button', { name: next === STEP_NAME.stay ? 'Go to step 2' : 'Go to step 3' }).click();
  await expect(page).toHaveURL(new RegExp(`/book/${next === STEP_NAME.stay ? 'stay' : 'finish'}`), { timeout: 30_000 });
};
const SUBMIT_BUTTON = 'Submit booking';
const SUBMIT_DIALOG = 'Submit this booking?';
const syntheticPdf = (label: string) => Buffer.from(`%PDF-1.4\n% ${label}\n%%EOF\n`);

/** Declutter (contract section 2): a hidden address shows the "Page not found" screen and never sends to sign-in. */
async function expectNotFound(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
  await expect(page, path).not.toHaveURL(/\/sign-in/);
}
/** The quotation addresses a person used to open from the menu or the Lead page. */
const QUOTATION_ADDRESSES = ['/app/quotations', '/app/quotations/new'] as const;

test.describe('B1.2 Lead to booking journey, no quotation (real local stack)', () => {
  test.skip(!configured, 'Real local Supabase stack not configured (LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, Supabase URL and secret key).');
  test.describe.configure({ mode: 'serial' });

  test.afterAll(async () => {
    if (!configured) return;
    await db(async (client) => {
      if (manifestIds.length > 0) await client.query(`select public.integration_manifest_close(id, 'b12-quote-to-booking') from unnest($1::uuid[]) as id`, [manifestIds]);
      if (switchWasOn === null) return;
      await client.query(`select set_config('tripnavigate.change_reason', 'b12-quote-to-booking.real.e2e.ts: restore the switches after the run', false)`);
      await client.query('update public.workflow_settings set service_items_enabled = $1 where id', [switchWasOn]);
      if (realBookingWasOn !== null) await client.query('update public.booking_settings set real_booking_enabled = $1 where id', [realBookingWasOn]);
    });
  });

  test('Lead without quotation actions → Bitrix Deal arrives → empty booking started from the Deal, typed and submitted; quotation addresses cannot be opened; Purchase sees no selling money', async ({ browser }, testInfo) => {
    test.setTimeout(900_000);
    mkdirSync(shotDir, { recursive: true });
    const tag = String(Date.now()).slice(-8);
    const csp = cspRecorder();
    const sourceLeadId = 700_000_000 + Number(tag.slice(-6)) * 10;
    const sourceDealId = sourceLeadId + 1;
    const start = istToday(30);
    const end = istToday(33);
    const fixtureFile = join(testInfo.project.testDir, '..', '..', 'supabase', 'fixtures', 'journeys', 'accounts_journey.sql');

    const leadId = await test.step('fixture: synthetic entity and users, the switch on, a Bitrix Lead header', async () => {
      await loadFixture(fixtureFile);
      return bitrixLead(sourceLeadId, `Synthetic Goa family trip ${tag}`);
    });

    const salesContext = await csp.track(browser, 'sales');
    const sales = await signInAndEnrol(salesContext, USERS.sales.email);

    await test.step('Lead page: one view with the Bitrix lead number and "Next: follow up in Bitrix"; no quotation action, also under ?tab=quotations', async () => {
      for (const path of [`/app/leads/${leadId}`, `/app/leads/${leadId}?tab=quotations`]) {
        await sales.goto(path);
        const main = sales.locator('main');
        // Not vacuous: the Lead itself is open to its Sales owner.
        await expect(main, path).toContainText(`BXL-${sourceLeadId}`);
        await expect(main, path).toContainText(`#${sourceLeadId}`);
        await expect(main, path).toContainText('Next: follow up in Bitrix');
        await expect(sales.getByRole('link', { name: 'New quotation' }), path).toHaveCount(0);
        await expect(sales.getByRole('button', { name: 'Create quotation' }), path).toHaveCount(0);
        await expect(sales.getByRole('region', { name: 'Quotations' }), path).toHaveCount(0);
        await expect(sales.getByRole('link', { name: 'Quotations' }), path).toHaveCount(0);
      }
      await sales.screenshot({ path: `${shotDir}/01-lead.png`, fullPage: true });
    });

    await test.step('Sales: the quotation addresses answer "Page not found"', async () => {
      for (const path of QUOTATION_ADDRESSES) await expectNotFound(sales, path);
    });

    const dealId = await test.step('Bitrix stand-in: the Deal made from this Lead arrives at Won - Payment Received', async () => bitrixDealFromLead(sourceDealId, sourceLeadId, `Synthetic Goa family trip ${tag}`));

    await test.step('Deal page: "Start booking" opens step 1 of an empty booking', async () => {
      await sales.goto(`/app/deals/${dealId}`);
      const startBooking = sales.getByRole('button', { name: 'Start booking', exact: true });
      await expect(startBooking).toHaveCount(1);
      await startBooking.click();
      await expect(sales).toHaveURL(new RegExp(`/app/deals/${dealId}/book/travellers(#customer|\\?at=customer)?$`), { timeout: 60_000 });
      // Nothing came from a quotation: the customer card starts empty.
      await expect(sales.locator('main').getByLabel('Name', { exact: true })).toHaveValue('');
    });

    await test.step('step 1: customer, trip and party typed; passengers with an ID proof each', async () => {
      const main = sales.locator('main');
      await main.getByLabel('Name', { exact: true }).fill('Synthetic Lead Customer');
      await main.getByLabel('Phone', { exact: true }).first().fill('9876500077');
      await main.getByLabel('Destination', { exact: true }).fill('Goa');
      await main.getByLabel('Travel date').fill(start);
      await main.getByRole('spinbutton', { name: 'Adults' }).fill('2');
      await main.getByLabel('Return date').fill(end);
      await main.getByLabel('Trip type', { exact: true }).selectOption('domestic');
      // Declutter (owner, 24 November): no contact tick. The card saves itself once every check passes (change 2, ruling D1).
      await expect(sales.getByLabel('I confirmed the contact details with the customer')).toHaveCount(0);
      await expect(sales.locator('#pill-customer')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });
      await expect.poll(() => db(async (client) => (await client.query<{ n: number | null }>(
        `select pax_total as n from public.booking_versions where deal_id = $1 and status = 'draft'`, [dealId])).rows[0]?.n ?? null), { timeout: 30_000 }).toBe(2);
      // Passenger rows come from the counts (no Add passenger); named rows save themselves.
      await main.getByLabel('Passenger 1 full name').fill('Synthetic Lead Traveller One');
      await main.getByLabel('Passenger 2 full name').fill('Synthetic Lead Traveller Two');
      await expect.poll(() => db(async (client) => (await client.query<{ n: string }>(
        'select count(*)::text as n from public.deal_travellers where deal_id = $1', [dealId])).rows[0]!.n), { timeout: 30_000 }).toBe('2');
      // Each passenger row has a visible "Attach ID proof" button that opens the ID proof dialog; it closes once stored.
      for (const who of ['Synthetic Lead Traveller One', 'Synthetic Lead Traveller Two']) {
        await main.getByRole('button', { name: `Upload ID proof for ${who}` }).click();
        const dialog = sales.getByRole('dialog', { name: `ID proof · ${who}` });
        await dialog.getByLabel('ID proof file').setInputFiles({ name: 'synthetic-id.pdf', mimeType: 'application/pdf', buffer: syntheticPdf(`Synthetic identity proof for ${who} ${tag}`) });
        await dialog.getByLabel('Customer agreed to share this ID for this booking').check();
        await dialog.getByRole('button', { name: `Upload ID proof for ${who}` }).click();
        await expect(dialog).toBeHidden({ timeout: 60_000 });
      }
      await expect(main).not.toContainText('still need ID proof', { timeout: 30_000 });
      await sales.screenshot({ path: `${shotDir}/02-travellers.png`, fullPage: true });
      await goToStep(sales, STEP_NAME.stay);
    });

    await test.step('step 2: a hotel covering every trip night, both passengers staying; no supplier estimate typed', async () => {
      const main = sales.locator('main');
      await main.getByRole('group', { name: 'Choose services' }).getByRole('button', { name: /Hotels/ }).click();
      await main.getByRole('button', { name: 'Add hotel', exact: true }).click();
      const hotel = sales.getByRole('dialog', { name: 'Add hotel stay' });
      await hotel.getByLabel('City').fill('Goa');
      await hotel.getByLabel('Hotel', { exact: true }).fill('Synthetic Beach Resort');
      await expect(hotel.getByLabel('Check-in')).toHaveValue(start);
      await hotel.getByLabel('Nights').fill('3');
      await expect(hotel.locator('#svc-who-line')).toContainText('2 of 2 chosen');
      await hotel.getByRole('button', { name: 'Save hotel' }).click();
      await expect(hotel).toBeHidden({ timeout: 30_000 });
      await expect(main).toContainText('Synthetic Beach Resort', { timeout: 30_000 });
      await expect(main.getByRole('status').filter({ hasText: /trip nights/ })).toContainText('3 / 3 trip nights have a hotel', { timeout: 30_000 });
      await goToStep(sales, STEP_NAME.finish);
    });

    await test.step('step 3: per-person price, Bill To, the payment plan and the written OK typed here; submit', async () => {
      const main = sales.locator('main');
      const price = main.locator('section#price');
      await price.getByLabel('Adult cost per person, rupees').fill('12000');
      await price.getByLabel('Adult markup per person, rupees').fill('3000');
      await expect(price.getByLabel('Adult selling price per person, rupees')).toHaveValue('15000.00');
      await expect(price).toContainText('₹30,000');
      await expect.poll(() => db(async (client) => (await client.query<{ t: string | null }>(
        `select c.selling_total_paise::text as t from public.booking_version_commercials c join public.booking_versions v on v.id = c.version_id
         where v.deal_id = $1 and v.status = 'draft'`, [dealId])).rows[0]?.t ?? null), { timeout: 30_000 }).toBe('3000000');

      const bill = main.locator('section#billTo');
      // Voice-note batch: Bill To is search first; the typed form opens with "Type the details instead".
      await bill.getByRole('button', { name: 'Type details instead' }).click();
      await bill.getByRole('button', { name: 'Use booking contact' }).click();
      await bill.getByLabel('Address', { exact: true }).fill('1 Synthetic Lane');
      await bill.getByLabel('City').fill('Jodhpur');
      await bill.getByLabel('State').selectOption('08');
      await bill.getByLabel('PIN code').fill('342001');
      // Bill To saves itself (change 2).
      await expect.poll(() => db(async (client) => (await client.query<{ pin: string | null }>(
        'select postal_code as pin from public.customer_billing_profiles where deal_id = $1', [dealId])).rows[0]?.pin ?? null), { timeout: 30_000 }).toBe('342001');

      const plan = main.locator('section#plan');
      // A new plan has no rows yet.
      await plan.getByRole('button', { name: 'Add instalment' }).click();
      await plan.getByLabel('Instalment 1', { exact: true }).fill('Advance');
      await plan.locator('#payment-1-amount').fill('10000');
      await plan.locator('#payment-1-due').fill(istToday());
      await plan.getByRole('button', { name: 'Add instalment' }).click();
      await plan.getByLabel('Instalment 2', { exact: true }).fill('Balance');
      await plan.locator('#payment-2-amount').fill('20000');
      await plan.locator('#payment-2-due').fill(istToday(15));
      await expect(plan).toContainText('matches the total');
      await expect.poll(() => db(async (client) => (await client.query<{ n: string }>(
        'select count(*)::text as n from public.booking_version_instalments where deal_id = $1', [dealId])).rows[0]!.n), { timeout: 30_000 }).toBe('2');
      await expect(sales.locator('#pill-plan')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });
      // Batch 4 (BN3, item 12): the first saved plan of a draft asks once whether the advance was received (only
      // where payments can be reported), once focus has left the instalment rows. This journey answers
      // "Not yet", which changes nothing.
      await sales.locator('#plan-heading').focus();
      const advanceAsk = sales.getByRole('dialog', { name: /^Has this (advance|payment) been received\?$/ });
      if (await advanceAsk.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)) {
        await advanceAsk.getByRole('button', { name: 'Not yet' }).click();
        await expect(advanceAsk).toBeHidden();
      }

      // The customer's written OK is uploaded in Book now (its own card, change 9): no quotation acceptance exists.
      // Declutter DC2 (dc2-brief step 3): the card is "Customer’s written OK" and the file label reads
      // "Screenshot or PDF of the customer saying yes" (was "Acceptance file").
      await expect(main.locator('section#ok')).toContainText('Customer’s written OK');
      await sales.getByLabel('Customer’s OK (screenshot or PDF)', { exact: true }).setInputFiles({ name: 'synthetic-acceptance.pdf', mimeType: 'application/pdf', buffer: syntheticPdf(`Synthetic acceptance ${tag}`) });
      await expect(main.locator('section#ok')).toContainText('synthetic-acceptance.pdf', { timeout: 30_000 });
      await expect(main.locator('section#ok')).not.toContainText(/Customer said yes to quotation/);
      await expect(sales.locator('#bf-ready').getByRole('heading', { name: 'Ready to submit' })).toBeVisible({ timeout: 30_000 });
      await sales.screenshot({ path: `${shotDir}/03-finish.png`, fullPage: true });
      // Book now v2 with O1 (owner, 16 November 2026): the footer "Review and submit" scrolls to the submit
      // card's own button and focuses it; the dialog opens from that button.
      await main.getByRole('button', { name: 'Review and submit' }).click();
      await expect(sales.locator('#bf-submit-trigger')).toBeFocused();
      await expect(sales.locator('#bf-submit-trigger')).toBeInViewport();
      await main.getByRole('region', { name: 'Submit' }).getByRole('button', { name: SUBMIT_BUTTON }).click();
      const dialog = sales.getByRole('dialog', { name: SUBMIT_DIALOG });
      await expect(dialog).toContainText('Tasks: 1 task for Purchase.', { timeout: 30_000 });
      await dialog.getByRole('button', { name: SUBMIT_BUTTON }).click();
      await expect(sales).toHaveURL(new RegExp(`/app/deals/${dealId}/book$`), { timeout: 60_000 });
      await expect(sales.locator('main')).toContainText('Submitted · accepted version 1');
      await expect(sales.locator('main')).not.toContainText(/Customer said yes to quotation/);
    });

    await test.step('one task, the typed total and plan reached the booking; no quotation exists for the Lead or the Deal', async () => {
      const facts = await db(async (client) => {
        const { rows: tasks } = await client.query<{ n: string }>('select count(*)::text as n from public.fulfilment_tasks where deal_id = $1', [dealId]);
        const { rows: total } = await client.query<{ total: string }>(
          `select c.selling_total_paise::text as total from public.booking_version_commercials c
           join public.booking_versions v on v.id = c.version_id where v.deal_id = $1 and v.status = 'confirmed'`,
          [dealId],
        );
        const { rows: plan } = await client.query<{ n: string }>('select count(*)::text as n from public.booking_version_instalments where deal_id = $1', [dealId]);
        const { rows: quotes } = await client.query<{ n: string }>(
          'select count(*)::text as n from public.quotations where lead_id = $1 or deal_id = $2 or linked_deal_id = $2',
          [leadId, dealId],
        );
        return { tasks: tasks[0]!.n, total: total[0]?.total, plan: plan[0]!.n, quotations: quotes[0]!.n };
      });
      expect(facts).toEqual({ tasks: '1', total: '3000000', plan: '2', quotations: '0' });
    });

    const purchase = await runPurchaseUser(tag);
    const purchaseContext = await csp.track(browser, 'purchase');
    const buyer = await signInAndEnrol(purchaseContext, purchase.email);
    await test.step('Purchase: the quotation addresses answer "Page not found"; the Lead addresses show no quotation and no price', async () => {
      for (const path of QUOTATION_ADDRESSES) await expectNotFound(buyer, path);
      for (const path of [`/app/leads/${leadId}`, `/app/leads/${leadId}?tab=quotations`]) {
        await buyer.goto(path);
        await expect(buyer.getByRole('region', { name: 'Quotations' })).toHaveCount(0);
        await expect(buyer.getByRole('link', { name: 'Quotations' })).toHaveCount(0);
        await expect(buyer.getByRole('link', { name: 'New quotation' })).toHaveCount(0);
        await expect(buyer.locator('main')).not.toContainText('₹');
      }
    });

    // Echo-A L8: Purchase privacy on every Deal tab, on the real stack (not only preview fixtures).
    // The Deal now holds a priced, submitted booking (₹30,000.00 and a two-part plan), a stored written
    // acceptance, ID proofs, and a Lead link. Sales is the positive control.
    const FORBIDDEN = [
      '₹',
      '30,000',
      'Selling price',
      'selling total',
      'selling price',
      'Final selling price',
      'Deal value',
      'Estimated margin',
      'Payment plan',
      'Reported, not verified',
      'Verified by Accounts',
      'Still to pay',
      'Dues',
      'Receipt',
      'Payment proof',
      'payment_proof',
      'synthetic-acceptance.pdf',
      'quotation_acceptance',
      'Came from Lead',
      'From lead',
      'from lead',
      'from Lead',
      'sellingTotal',
      'estimatedMargin',
      'amountPaise',
    ];
    // R2 tabs: Overview · Services and tasks · Money · Documents · Messages · History; the retired ?tab=quotations opens Documents.
    const DEAL_TABS = ['', '?tab=overview', '?tab=services', '?tab=quotations', '?tab=documents', '?tab=money', '?tab=messages', '?tab=history', '?tab=not-a-tab'];

    await test.step('control: Sales sees the Money tab, the Lead link on Overview and the written acceptance in Documents', async () => {
      await sales.goto(`/app/deals/${dealId}`);
      const tabs = sales.getByRole('navigation', { name: 'Deal sections' });
      await expect(tabs.getByRole('link', { name: 'Money' })).toHaveCount(1);
      // Declutter DC1: the header has no "From lead"; the Overview Bitrix row reads "Deal #… · stage · from lead BXL-…".
      // The Sales owner of a Deal with services lands on Services, so Overview is opened by its address.
      await sales.goto(`/app/deals/${dealId}?tab=overview`);
      const bitrixRow = sales.locator('main [data-slot="overview-bitrix"]');
      await expect(bitrixRow).toContainText(`Deal #${sourceDealId}`);
      await expect(bitrixRow).toContainText(`from Lead BXL-${sourceLeadId}`);
      await expect(bitrixRow.getByRole('link', { name: `BXL-${sourceLeadId}` })).toHaveAttribute('href', `/app/leads/${leadId}`);
      await sales.goto(`/app/deals/${dealId}?tab=money`);
      await expect(sales.locator('main')).toContainText('₹30,000.00');
      await sales.goto(`/app/deals/${dealId}?tab=documents`);
      await expect(sales.locator('main')).toContainText('synthetic-acceptance.pdf');
    });

    await test.step('Purchase assigned to the Deal: no money, no acceptance or payment files, no Lead link, on every tab and in raw HTML', async () => {
      // SYNTHETIC FIXTURE STEP: no assignment screen exists, so the run's Purchase user is assigned in Postgres.
      const assigned = await db((client) =>
        client.query(
          `insert into public.deal_assignments (deal_id, legal_entity_id, user_id, assignment_kind, assigned_by)
           select d.id, d.legal_entity_id, $2, 'purchase', $3 from public.deals d where d.id = $1`,
          [dealId, purchase.id, USERS.sales.id],
        ),
      );
      expect(assigned.rowCount, 'synthetic Purchase assignment inserted').toBe(1);
      const reference = await db(async (client) => (await client.query<{ reference: string }>('select reference from public.deals where id = $1', [dealId])).rows[0]!.reference);
      for (const tab of DEAL_TABS) {
        const path = `/app/deals/${dealId}${tab}`;
        await buyer.goto(path);
        const main = buyer.locator('main');
        // Not vacuous: the Deal itself is open to this Purchase user.
        await expect(main, path).toContainText(reference);
        const tabsNav = buyer.getByRole('navigation', { name: 'Deal sections' });
        await expect(tabsNav.getByRole('link', { name: 'Overview' }), path).toHaveCount(1);
        await expect(tabsNav.getByRole('link', { name: 'Money' }), path).toHaveCount(0);
        await expect(tabsNav.getByRole('link', { name: 'Quotations' }), path).toHaveCount(0);
        await expect(tabsNav.getByRole('link', { name: 'Messages' }), path).toHaveCount(0);
        const html = await (await buyer.request.get(path)).text();
        for (const hidden of FORBIDDEN) {
          await expect(main, `${path}: ${hidden}`).not.toContainText(hidden);
          expect(html, `${path} raw HTML: ${hidden}`).not.toContain(hidden);
        }
      }
      // Money, Messages and unknown tabs fall back to Overview (Purchase's default tab); the retired
      // ?tab=quotations opens the same tab as ?tab=documents. Documents lists no customer acceptance,
      // booking acceptance or payment-proof file.
      for (const tab of ['?tab=money', '?tab=messages', '?tab=not-a-tab']) {
        await buyer.goto(`/app/deals/${dealId}${tab}`);
        await expect(buyer.getByRole('navigation', { name: 'Deal sections' }).getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
      }
      await buyer.goto(`/app/deals/${dealId}?tab=documents`);
      const documentsCurrent = await buyer.getByRole('navigation', { name: 'Deal sections' }).locator('[aria-current="page"]').innerText();
      await buyer.goto(`/app/deals/${dealId}?tab=quotations`);
      await expect(buyer.getByRole('navigation', { name: 'Deal sections' }).locator('[aria-current="page"]')).toHaveText(documentsCurrent);
      await buyer.goto(`/app/deals/${dealId}?tab=documents`);
      const documents = buyer.locator('main');
      await expect(buyer.getByRole('heading', { name: 'Documents', exact: true })).toBeVisible();
      for (const hidden of ['Customer’s acceptance message', 'Acceptance file', 'Customer’s OK (screenshot or PDF)', 'Payment proof', 'Booking version', 'Booking file']) {
        await expect(documents, `documents: ${hidden}`).not.toContainText(hidden);
      }
      await buyer.screenshot({ path: `${shotDir}/purchase-deal-documents.png`, fullPage: true });
    });

    expect(csp.violations).toEqual([]);
    await Promise.all([salesContext.close(), purchaseContext.close()]);
  });
});
