import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { cspRecorder, enrolTotpViaUi, istToday, signInViaUi, withDb } from '../helpers/browser-journey';
import { isLoopbackDatabaseUrl, isLoopbackUrl } from '../helpers/test-env.mjs';

/**
 * Batch 4 (BN3) Book now journey against a REAL local Supabase stack, served
 * by the production build (playwright.real.config.ts), contract
 * contract-batch4-booknow.md section 6. The lead runs it; never against a
 * hosted database.
 *
 * Sales starts Book now on a fresh synthetic Deal; adds a hotel with a city
 * picked from the list and a room category; a flight with Air India whose
 * number saves as "AI - 470"; a Full trip car for 5 days, 2 vehicles, priced
 * per vehicle per day; an Airport pickup that fills itself from the one
 * flight. The first payment plan save asks about the advance; "Yes, tell
 * Accounts" opens the report with the amount, and the report goes with a proof
 * file. Sales submits. A Purchase person sees the car task budget as days ×
 * vehicles × rate and cannot open the proof address (404); an Accounts person
 * opens the reported payment and the proof link answers.
 *
 * Fixture steps (synthetic, local only, never user-entered booking facts):
 * the synthetic finance entity and users of the Accounts journey
 * (supabase/fixtures/journeys/accounts_journey.sql), one run-local Purchase
 * person in the same entity, a fresh run-tagged Deal header, and the
 * service_items_enabled switch for the run (restored afterwards). Read-only
 * checks use the local owner connection.
 *
 * Skips without a real stack; fails (never skips) when REQUIRE_REAL_STACK=1.
 */

const fixturePassword = process.env.LOCAL_FIXTURE_PASSWORD;
const databaseUrl = process.env.TEST_DATABASE_URL;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const secretKey = process.env.SUPABASE_SECRET_KEY;
const configured = Boolean(fixturePassword && databaseUrl && supabaseUrl && secretKey);

if (process.env.REQUIRE_REAL_STACK === '1' && !configured) {
  throw new Error('REQUIRE_REAL_STACK=1 but LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, the Supabase URL or the secret key is missing: the BN3 Book now journey must run, not skip.');
}
if (configured && (!isLoopbackUrl(supabaseUrl) || !isLoopbackDatabaseUrl(databaseUrl))) {
  throw new Error('The BN3 Book now journey runs only against a loopback Supabase stack and database.');
}

const ENTITY_ID = 'e0000000-0000-4000-8000-0000000000f0';
const ENTITY_CODE = 'SYNTHETIC_FIN';
const USERS = {
  a: { id: 'a0000000-0000-4000-8000-000000000101', email: 'accounts.fin.a@example.test', name: 'Synthetic Accounts Finance A' },
  // Not signed in here, but the shared fixture file gives this person a staff profile: created here too
  // (idempotently, as the other journeys do), so this journey also runs on its own.
  b: { id: 'a0000000-0000-4000-8000-000000000102', email: 'accounts.fin.b@example.test', name: 'Synthetic Accounts Finance B' },
  sales: { id: 'a0000000-0000-4000-8000-000000000103', email: 'sales.fin@example.test', name: 'Synthetic Sales Finance' },
} as const;
/** Run-local Purchase person in the synthetic entity (not in the shared fixture file). */
const PURCHASE = { id: 'a0000000-0000-4000-8000-0000000b4e01', email: 'purchase.bn3@example.test', name: 'Synthetic Purchase BN3' } as const;
const shotDir = 'test-results/real-journey/bn3';
const noPersist = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } as const;
const db = <T>(fn: Parameters<typeof withDb<T>>[1]) => withDb(databaseUrl!, fn);

let switchWasOn: boolean | null = null;

async function loadFixture(fixtureFile: string) {
  await db(async (client) => {
    const { rows } = await client.query<{ environment: string }>('select environment from public.deployment_settings where id');
    expect(rows[0]?.environment, "the BN3 journey needs the 'test' deployment environment").toBe('test');
  });
  const admin = createClient(supabaseUrl!, secretKey!, { auth: noPersist });
  for (const user of [...Object.values(USERS), PURCHASE]) {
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
    await client.query(
      `insert into public.staff_profiles (user_id, display_name, work_email, status, activated_at)
       values ($1, $2, $3, 'active', now()) on conflict (user_id) do nothing`,
      [PURCHASE.id, PURCHASE.name, PURCHASE.email],
    );
    await client.query(
      `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
       select $1, b.legal_entity_id, b.id, 'purchase', 'active' from public.branches b
       where b.legal_entity_id = $2 and b.code = 'FBR'
         and not exists (select 1 from public.memberships m where m.user_id = $1 and m.branch_id = b.id and m.role_code = 'purchase')`,
      [PURCHASE.id, ENTITY_ID],
    );
    await client.query('delete from auth.mfa_factors where user_id = any($1::uuid[])', [[...Object.values(USERS), PURCHASE].map((u) => u.id)]);
    const { rows: s } = await client.query<{ on: boolean }>('select service_items_enabled as "on" from public.workflow_settings where id');
    switchWasOn = s[0]!.on;
    await client.query(
      `select set_config('tripnavigate.change_reason', 'bn3-book-now.real.e2e.ts: switch on for the run', false);
       update public.workflow_settings set service_items_enabled = true where id`,
    );
  });
}

/** A fresh synthetic Deal (header only: no booking fact is written here). */
async function newDeal(reference: string, title: string): Promise<string> {
  return db(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id)
       select b.legal_entity_id, b.id, $1, $2, $3 from public.branches b
       where b.legal_entity_id = $4 and b.code = 'FBR' returning id`,
      [reference, title, USERS.sales.id, ENTITY_ID],
    );
    expect(rows, `synthetic deal ${reference}`).toHaveLength(1);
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

const SUBMIT_BUTTON = 'Submit booking and create tasks';
const SUBMIT_DIALOG = 'Submit this booking?';
const PROOF_FILE = 'synthetic-advance-proof.pdf';
const syntheticPdf = (label: string) => Buffer.from(`%PDF-1.4\n% ${label}\n%%EOF\n`);

test.describe('BN3 Book now journey (real local stack)', () => {
  test.skip(!configured, 'Real local Supabase stack not configured (LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, Supabase URL and secret key).');
  test.describe.configure({ mode: 'serial' });

  test.afterAll(async () => {
    if (!configured || switchWasOn === null) return;
    await db(async (client) => {
      await client.query(`select set_config('tripnavigate.change_reason', 'bn3-book-now.real.e2e.ts: restore the switch after the run', false)`);
      await client.query('update public.workflow_settings set service_items_enabled = $1 where id', [switchWasOn]);
    });
  });

  test('city list, room category, airline code, per-day car, pickup from the flight, advance question with proof; Purchase and Accounts views', async ({ browser }, testInfo) => {
    test.setTimeout(900_000);
    mkdirSync(shotDir, { recursive: true });
    const tag = String(Date.now()).slice(-8);
    const csp = cspRecorder();
    const ref = `SYN-BN3-${tag}`;
    const fixtureFile = join(testInfo.project.testDir, '..', '..', 'supabase', 'fixtures', 'journeys', 'accounts_journey.sql');
    // Trip dates from today, so the run never depends on the calendar: 5 days, first to last inclusive.
    const start = istToday(30);
    const end = istToday(34);

    const dealId = await test.step('fixture: synthetic entity and users, a fresh Deal header, the switch on', async () => {
      await loadFixture(fixtureFile);
      return newDeal(ref, 'Synthetic BN3 Book now journey');
    });
    const draftId = () =>
      db(async (client) => (await client.query<{ id: string }>(`select id from public.booking_versions where deal_id = $1 and status = 'draft'`, [dealId])).rows[0]?.id ?? null);

    const salesContext = await csp.track(browser, 'sales');
    const sales = await signInAndEnrol(salesContext, USERS.sales.email);
    const main = sales.locator('main');

    await test.step('Sales starts Book now; step 1 customer, trip, one adult with ID proof', async () => {
      await sales.goto(`/app/deals/${dealId}`);
      await sales.getByRole('button', { name: 'Start booking', exact: true }).click();
      await expect(sales).toHaveURL(new RegExp(`/app/deals/${dealId}/book/travellers`), { timeout: 60_000 });
      await main.getByLabel('Name', { exact: true }).fill('Synthetic BN3 Customer');
      await main.getByLabel('Phone', { exact: true }).first().fill('9876500471');
      await main.getByLabel('Destination', { exact: true }).fill('Udaipur');
      await main.getByLabel('Travel date').fill(start);
      await main.getByLabel('Return date').fill(end);
      await main.getByRole('spinbutton', { name: 'Adults' }).fill('1');
      await main.getByLabel('Trip type', { exact: true }).selectOption('domestic');
      await expect(sales.locator('#pill-customer')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });
      const who = 'Synthetic BN3 Traveller';
      await main.getByLabel('Passenger 1 full name').fill(who);
      await expect.poll(() => db(async (client) => (await client.query<{ n: string }>(
        'select count(*)::text as n from public.deal_travellers where deal_id = $1', [dealId])).rows[0]!.n), { timeout: 30_000 }).toBe('1');
      await main.getByRole('button', { name: `Attach ID proof for ${who}` }).click();
      const id = sales.getByRole('dialog', { name: `ID proof · ${who}` });
      await id.getByLabel('ID proof file').setInputFiles({ name: 'synthetic-id.pdf', mimeType: 'application/pdf', buffer: syntheticPdf(`Synthetic identity proof ${ref}`) });
      await expect(id.getByLabel('Customer agreed to share this ID for this booking')).toBeChecked();
      await id.getByRole('button', { name: `Attach ID proof for ${who}` }).click();
      await expect(id).toBeHidden({ timeout: 60_000 });
      await main.getByRole('button', { name: 'Go to step 2' }).click();
      await expect(sales).toHaveURL(/\/book\/stay/, { timeout: 30_000 });
    });

    await test.step('hotel: City picked from the list, Room category from the dropdown', async () => {
      await main.getByRole('group', { name: 'Choose services' }).getByRole('button', { name: /Hotels/ }).click();
      await main.getByRole('button', { name: 'Add hotel', exact: true }).click();
      const hotel = sales.getByRole('dialog', { name: 'Add hotel stay' });
      const city = hotel.getByRole('combobox', { name: 'City' });
      await city.fill('udai');
      await hotel.getByRole('listbox', { name: 'Matches' }).first().getByRole('option', { name: 'Udaipur' }).click();
      await expect(city).toHaveValue('Udaipur');
      const name = hotel.getByRole('combobox', { name: 'Hotel' });
      await name.fill('Synthetic BN3 Lake Hotel');
      await name.press('Escape');
      await expect(hotel.getByLabel('Check-in')).toHaveValue(start);
      await hotel.getByLabel('Nights').fill('4');
      await hotel.getByLabel('Room category').selectOption('Deluxe');
      await hotel.getByLabel('Rooms: our cost per night').fill('9000');
      await hotel.getByRole('button', { name: 'Save hotel' }).click();
      await expect(hotel).toBeHidden({ timeout: 30_000 });
      await expect(main).toContainText('Synthetic BN3 Lake Hotel', { timeout: 30_000 });
      const facts = await db(async (client) => (await client.query<{ city: string; room: string }>(
        `select f.facts ->> 'city' as city, f.facts ->> 'roomType' as room from public.service_item_facts f
         join public.service_items i on i.id = f.service_item_id
         where i.deal_id = $1 and i.service_type = 'hotel' and f.booking_version_id = $2`, [dealId, await draftId()])).rows[0]);
      expect(facts).toEqual({ city: 'Udaipur', room: 'Deluxe' });
    });

    await test.step('flight: Air India picked, the number saves as "AI - 470"', async () => {
      await main.getByRole('group', { name: 'Choose services' }).getByRole('button', { name: /Flights/ }).click();
      await main.getByRole('button', { name: 'Add flight', exact: true }).click();
      const flight = sales.getByRole('dialog', { name: 'Add flight' });
      await flight.locator('#ap-from').fill('DEL');
      await flight.locator('#ap-from').press('Enter');
      await flight.locator('#ap-to').fill('UDR');
      await flight.locator('#ap-to').press('Enter');
      await expect(flight.locator('#svc-seg-1-date')).toHaveValue(start);
      const airline = flight.getByRole('combobox', { name: 'Airline' });
      await airline.fill('air india');
      await expect(flight.getByRole('listbox').first().getByRole('option').first()).toContainText('Air India');
      await airline.press('ArrowDown');
      await airline.press('Enter');
      await expect(airline).toHaveValue('Air India');
      await flight.getByRole('textbox', { name: 'Flight number, digits after AI' }).fill('470');
      await flight.locator('#svc-fare-adult').fill('8000');
      await flight.getByRole('button', { name: 'Save flight' }).click();
      await expect(flight).toBeHidden({ timeout: 30_000 });
      await expect(main.getByRole('region', { name: /^Flights/ })).toContainText('AI - 470', { timeout: 30_000 });
      await expect.poll(() => db(async (client) => JSON.stringify((await client.query<{ facts: unknown }>(
        `select f.facts from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
         where i.deal_id = $1 and i.service_type = 'flight'`, [dealId])).rows[0]?.facts ?? null)), { timeout: 30_000 }).toContain('AI - 470');
    });

    await test.step('Full trip car: 5 days × 2 vehicles × per-day rate, stored as the budget', async () => {
      await main.getByRole('group', { name: 'Choose services' }).getByRole('button', { name: /Cars/ }).click();
      await main.getByRole('button', { name: 'Add car', exact: true }).click();
      const car = sales.getByRole('dialog', { name: 'Add car' });
      await car.getByRole('radio', { name: 'Full trip' }).click();
      await car.getByLabel('Vehicle', { exact: true }).selectOption('Innova');
      await car.getByLabel('Number of vehicles').fill('2');
      await car.getByLabel('Route', { exact: true }).fill('Udaipur sightseeing');
      await car.getByLabel('Tour start').fill(start);
      await car.getByLabel('Tour end').fill(end);
      await car.getByLabel(/Our cost per vehicle, per day/).fill('3500');
      await expect(car.getByText(/^5 days × 2 vehicles × .*3,500 = .*35,000$/)).toBeVisible();
      await car.getByRole('button', { name: 'Save car' }).click();
      await expect(car).toBeHidden({ timeout: 30_000 });
      await expect.poll(() => db(async (client) => (await client.query<{ budget: string }>(
        `select f.purchase_budget_paise::text as budget from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
         where i.deal_id = $1 and i.service_type = 'transfer' and f.facts ->> 'rateBasis' = 'day'`, [dealId])).rows[0]?.budget ?? null), { timeout: 30_000 }).toBe('3500000');
    });

    await test.step('Airport pickup fills itself from the one flight; nothing to choose', async () => {
      await main.getByRole('button', { name: 'Add car', exact: true }).click();
      const car = sales.getByRole('dialog', { name: 'Add car' });
      await car.getByRole('radio', { name: 'Airport pickup' }).click();
      // The short confirmation is the form's toast, outside the drawer, shown for about 3 seconds. The flight
      // above was typed without times, so the toast asks for the pickup time instead (contract 3.4).
      await expect(sales.getByText(/^(Filled from flight .+ and the hotel\. Check and change if needed\.|The flight has no landing time yet\. Add the pickup time\.)$/)).toBeVisible();
      await expect(sales.locator('#svc-flightItemId')).not.toHaveValue('');
      await expect(sales.locator('#svc-pickup')).toHaveValue(/UDR.*AI - 470/);
      await expect(sales.locator('#svc-date')).toHaveValue(start);
      if ((await sales.locator('#svc-pickupTime').inputValue()) === '') await sales.locator('#svc-pickupTime').fill('11:30');
      await sales.locator('#svc-vehicleType').selectOption('Sedan');
      await car.getByLabel(/^Our cost per vehicle/).fill('1500');
      await car.getByRole('button', { name: 'Save car' }).click();
      await expect(car).toBeHidden({ timeout: 30_000 });
      await expect.poll(() => db(async (client) => (await client.query<{ n: string }>(
        `select count(*)::text as n from public.service_items where deal_id = $1 and service_type = 'transfer'`, [dealId])).rows[0]!.n), { timeout: 30_000 }).toBe('2');
      await sales.screenshot({ path: `${shotDir}/01-services.png`, fullPage: true });
      await main.getByRole('button', { name: 'Go to step 3' }).click();
      await expect(sales).toHaveURL(/\/book\/finish/, { timeout: 30_000 });
    });

    await test.step('price and Bill To save themselves', async () => {
      const price = main.locator('section#price');
      await price.getByLabel('Adult purchase per person, rupees').fill('40000');
      await price.getByLabel('Adult markup per person, rupees').fill('7500');
      await expect(price).toContainText('₹47,500');
      // As every other journey does: Bill To starts after the price save (and the page refresh after it) has
      // landed. Second CI run: typed straight away, the Bill To save met that save's refresh, the server could
      // not confirm it, and the card paused (nothing more is sent until an edit or "Try again").
      await expect.poll(() => db(async (client) => (await client.query<{ t: string | null }>(
        `select c.selling_total_paise::text as t from public.booking_version_commercials c join public.booking_versions v on v.id = c.version_id
         where v.deal_id = $1 and v.status = 'draft'`, [dealId])).rows[0]?.t ?? null), { timeout: 30_000 }).toBe('4750000');
      await expect(sales.locator('#pill-price')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });
      const bill = main.locator('section#billTo');
      await bill.getByRole('button', { name: 'Type the details instead' }).click();
      await bill.getByRole('button', { name: 'Use booking contact' }).click();
      await bill.getByLabel('Address', { exact: true }).fill('1 Synthetic Lane');
      const city = bill.getByLabel('City');
      await city.fill('Jodhpur');
      await city.press('Escape');
      await bill.getByLabel('State').selectOption('08');
      await bill.getByLabel('PIN code').fill('342001');
      await expect(sales.locator('#pill-billTo')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });
      await expect.poll(() => db(async (client) => (await client.query<{ pin: string | null }>(
        'select postal_code as pin from public.customer_billing_profiles where deal_id = $1', [dealId])).rows[0]?.pin ?? null), { timeout: 30_000 }).toBe('342001');
    });

    await test.step('first plan save asks about the advance; Yes opens the report with the amount; the report goes with a proof file', async () => {
      const plan = main.locator('section#plan');
      await plan.getByRole('button', { name: 'Add instalment' }).click();
      await plan.getByRole('button', { name: 'Add instalment' }).click();
      await plan.locator('#payment-1-amount').fill('10000');
      await plan.locator('#payment-1-due').fill(istToday());
      await plan.locator('#payment-2-amount').fill('37500');
      await plan.locator('#payment-2-due').fill(istToday(20));
      await expect(plan).toContainText('matches the total');
      await expect(sales.locator('#pill-plan')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });
      // The question waits while focus is in the instalment rows; it opens once focus leaves them.
      await sales.locator('#plan-heading').focus();
      const ask = sales.getByRole('dialog', { name: 'Has this advance been received?' });
      await expect(ask).toBeVisible({ timeout: 30_000 });
      await expect(ask).toContainText('Advance: ₹10,000, due');
      await ask.getByRole('button', { name: 'Yes, tell Accounts' }).click();
      await expect(ask).toBeHidden();
      const card = main.locator('details#sec-claim');
      await expect(card).toHaveAttribute('open', '');
      await expect(card.locator('#bk-claim-mode')).toBeFocused();
      await expect(card.locator('#bk-claim-amount')).toHaveValue('10000');
      const claim = sales.getByRole('form', { name: 'Tell Accounts about a payment' });
      await claim.getByLabel('How they paid').selectOption('cash');
      await claim.getByLabel('Paid on').fill(istToday());
      await claim.getByLabel('Paid by').fill('Synthetic BN3 Customer');
      await claim.getByLabel('Proof of payment (optional)').setInputFiles({ name: PROOF_FILE, mimeType: 'application/pdf', buffer: syntheticPdf(`Synthetic advance proof ${ref}`) });
      await claim.getByRole('button', { name: 'Send to Accounts' }).click();
      await expect(main).toContainText('Sent to Accounts with the proof. It is not money until Accounts checks it.', { timeout: 60_000 });
      await expect(main.getByRole('list', { name: 'Proof files' }).getByRole('link', { name: PROOF_FILE })).toBeVisible({ timeout: 30_000 });
      const proofs = await db(async (client) => (await client.query<{ status: string; uploaded_by: string }>(
        'select status, uploaded_by from public.customer_payment_claim_proofs where deal_id = $1', [dealId])).rows);
      expect(proofs).toEqual([{ status: 'stored', uploaded_by: USERS.sales.id }]);
    });

    await test.step('acceptance proof, then submit', async () => {
      await sales.getByLabel('Screenshot or PDF of the customer saying yes').setInputFiles({ name: 'synthetic-acceptance.pdf', mimeType: 'application/pdf', buffer: syntheticPdf(`Synthetic acceptance ${ref}`) });
      await expect(sales.locator('section#ok')).toContainText('synthetic-acceptance.pdf', { timeout: 30_000 });
      await expect(sales.locator('#bf-ready').getByRole('heading', { name: 'Ready to submit' })).toBeVisible({ timeout: 30_000 });
      await sales.screenshot({ path: `${shotDir}/02-finish.png`, fullPage: true });
      await main.getByRole('region', { name: 'Submit' }).getByRole('button', { name: SUBMIT_BUTTON }).click();
      const dialog = sales.getByRole('dialog', { name: SUBMIT_DIALOG });
      await dialog.getByRole('button', { name: SUBMIT_BUTTON }).click();
      await expect(sales).toHaveURL(new RegExp(`/app/deals/${dealId}/book$`), { timeout: 60_000 });
      await expect(main).toContainText('Submitted · accepted version 1');
    });

    const href = `/app/bookings/claim-proof/${await db(async (client) => (await client.query<{ id: string }>(
      `select id from public.customer_payment_claim_proofs where deal_id = $1 and status = 'stored'`, [dealId])).rows[0]!.id)}`;

    const pContext = await csp.track(browser, 'purchase');
    const purchase = await signInAndEnrol(pContext, PURCHASE.email);
    await test.step('Purchase: the per-day car task shows days × vehicles × rate as its budget; the proof address is 404', async () => {
      const taskId = await db(async (client) => (await client.query<{ id: string }>(
        `select t.id from public.fulfilment_tasks t
         join public.service_item_facts f on f.service_item_id = t.service_item_id and f.booking_version_id = t.booking_version_id
         where t.deal_id = $1 and f.facts ->> 'rateBasis' = 'day'`, [dealId])).rows[0]!.id);
      await purchase.goto(`/app/purchase/${taskId}?tab=details`);
      const budget = purchase.getByRole('region', { name: 'Travellers and budget' });
      await expect(budget).toContainText('Approved budget', { timeout: 30_000 });
      await expect(budget).toContainText('₹35,000');
      const refused = await purchase.request.get(href, { maxRedirects: 0 });
      expect(refused.status()).toBe(404);
      expect(refused.headers()['location']).toBeUndefined();
    });

    const aContext = await csp.track(browser, 'accounts-a');
    const a = await signInAndEnrol(aContext, USERS.a.email);
    await test.step('Accounts opens the reported payment; "Proof from Sales" links the file and the link answers', async () => {
      await a.goto(`/app/accounts/deals/${dealId}?tab=money`);
      const claims = a.getByRole('region', { name: 'Payments reported by Sales' });
      await expect(claims).toContainText('Proof from Sales', { timeout: 30_000 });
      const link = claims.getByRole('link', { name: PROOF_FILE });
      await expect(link).toHaveAttribute('href', href);
      await expect(claims).toContainText(`attached by ${USERS.sales.name}`);
      const signed = await a.request.get(href, { maxRedirects: 0 });
      expect(signed.status()).toBe(302);
      expect(signed.headers()['cache-control']).toContain('no-store');
      const file = await a.request.get(signed.headers()['location']!);
      expect(file.status()).toBe(200);
      expect((await file.body()).subarray(0, 5).toString()).toBe('%PDF-');
      await a.screenshot({ path: `${shotDir}/03-accounts-proof.png`, fullPage: true });
    });

    expect(csp.violations).toEqual([]);
    await Promise.all([salesContext.close(), pContext.close(), aContext.close()]);
  });
});
