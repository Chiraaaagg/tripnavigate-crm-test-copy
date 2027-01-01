import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type pg from 'pg';
import { challengeViaUi, istToday, signInViaUi, totpCode, withDb } from '../helpers/browser-journey';
import { isLoopbackDatabaseUrl, isLoopbackUrl } from '../helpers/test-env.mjs';

/**
 * Issues batch 1, QF "Desk counts" (plan.md Batch 1; verify-queues.md: on live a
 * Flight person with one held flight landed on an empty Not taken tab). Real
 * browser journey against a disposable local Supabase stack served by the
 * production build:
 *
 *   A Flight person holds one flight of a flight-only Deal. From Home, the
 *   "My Flight tasks" row (issues batch 5, QU5: was "Flight tasks to take or
 *   finish") opens the Flight queue on My tasks (the tab is marked current),
 *   and the held Deal is the row shown. The old address `?show=not_taken`
 *   still opens New tasks.
 *
 * Run-tagged synthetic staff and Deal are created here (no shared fixture
 * user). Skips without a real stack; fails (never skips) when
 * REQUIRE_REAL_STACK=1 and anything is missing. Selectors follow
 * flight-flow.real.e2e.ts and home.e2e.ts.
 */

const databaseUrl = process.env.TEST_DATABASE_URL;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_PUBLISHABLE_KEY;
const secretKey = process.env.SUPABASE_SECRET_KEY;
const configured = Boolean(databaseUrl && supabaseUrl && publishableKey && secretKey);

if (process.env.REQUIRE_REAL_STACK === '1' && !configured) {
  throw new Error('REQUIRE_REAL_STACK=1 but TEST_DATABASE_URL, the Supabase URL, publishable key or secret key is missing: the desk landing journey must run, not skip.');
}
if (configured && (!isLoopbackUrl(supabaseUrl) || !isLoopbackDatabaseUrl(databaseUrl))) {
  throw new Error('The desk landing journey runs only against a loopback Supabase stack and database.');
}

const noPersist = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } as const;
const PASSWORD = `E2e-${randomUUID()}-Pw1`;

const USERS = {
  sales: { id: 'a0000000-0000-4000-8000-0000000009f1', email: 'e2e.qfland.sales@example.test', name: 'E2E Landing Sales', role: 'sales', branch: 'DEL' },
  flight: { id: 'a0000000-0000-4000-8000-0000000009f2', email: 'e2e.qfland.flight@example.test', name: 'E2E Landing Flight', role: 'flight', branch: 'JDH' },
} as const;
type UserKey = keyof typeof USERS;

const SELLING_PAISE = '3456789';
const TRAVELLERS = [{ fullName: 'Synthetic Landing Traveller', type: 'adult', seq: 1 }];
const TRIP_DATE = istToday(40);
const FLIGHT = {
  entryMode: 'typed', passengers: 1, cabin: 'Economy', preferredTime: null, notes: null,
  segments: [{ from: 'JDH', to: 'DEL', date: TRIP_DATE, airline: 'Air India', flightNo: 'AI 470', departTime: '10:35', arriveTime: '11:50' }],
};

const db = <T>(fn: (client: pg.Client) => Promise<T>) => withDb(databaseUrl!, fn);
const admin = () => createClient(supabaseUrl!, secretKey!, { auth: noPersist });
const sha = () => randomBytes(32).toString('hex');
const fakePdf = (size = 2048): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(size));
  out.fill(32);
  out.set(Buffer.from('%PDF-1.4\n% synthetic test file\n'), 0);
  return out;
};

/** Runs one statement as `userId` the way PostgREST does (aal2 claims, role authenticated), committed. */
async function asUser<T = unknown>(userId: string, sql: string, params: unknown[] = []): Promise<T> {
  return db(async (client) => {
    await client.query('begin');
    try {
      const now = Math.floor(Date.now() / 1000);
      const claims = { sub: userId, role: 'authenticated', aal: 'aal2', aud: 'authenticated', iat: now, exp: now + 900,
        amr: [{ method: 'password', timestamp: now - 30 }, { method: 'totp', timestamp: now - 30 }] };
      await client.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
      await client.query('set local role authenticated');
      const { rows } = await client.query<{ r: T }>(sql, params);
      await client.query('commit');
      return rows[0]?.r as T;
    } catch (error) {
      await client.query('rollback');
      throw error;
    }
  });
}
async function putObject(bucket: string, path: string, bytes: Uint8Array<ArrayBuffer>, mime: string) {
  const { error } = await admin().storage.from(bucket).upload(path, new Blob([bytes], { type: mime }), { contentType: mime, upsert: false });
  if (error) throw new Error(`upload to ${bucket} failed: ${error.message}`);
}

/** SYNTHETIC FIXTURE STEP: the two people, signed up with TOTP (as flight-flow.real.e2e.ts prepareUsers). */
async function prepareUsers(): Promise<Record<UserKey, string>> {
  await db(async (client) => {
    const { rows } = await client.query<{ environment: string }>('select environment from public.deployment_settings where id');
    expect(rows[0]?.environment, "the journey needs the 'test' deployment environment").toBe('test');
  });
  const a = admin();
  for (const u of Object.values(USERS)) {
    const created = await a.auth.admin.createUser({ id: u.id, email: u.email, password: PASSWORD, email_confirm: true });
    if (created.error) {
      if (!/already/i.test(created.error.message)) throw new Error(`could not create ${u.email}: ${created.error.message}`);
      const updated = await a.auth.admin.updateUserById(u.id, { password: PASSWORD });
      if (updated.error) throw new Error(`could not reset ${u.email}: ${updated.error.message}`);
    }
  }
  await db(async (client) => {
    for (const u of Object.values(USERS)) {
      await client.query(`insert into public.staff_profiles (user_id, display_name, work_email, status, activated_at)
        values ($1, $2, $3, 'active', now()) on conflict (user_id) do nothing`, [u.id, u.name, u.email]);
      await client.query(
        `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
         select $1, b.legal_entity_id, b.id, $2, 'active' from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
         where e.code = 'HOLIDAY_CHACHA' and b.code = $3
           and not exists (select 1 from public.memberships m where m.user_id = $1 and m.branch_id = b.id and m.role_code = $2)`,
        [u.id, u.role, u.branch]);
    }
    await client.query('delete from auth.mfa_factors where user_id = any($1::uuid[])', [Object.values(USERS).map((u) => u.id)]);
  });
  const secrets = {} as Record<UserKey, string>;
  for (const [key, u] of Object.entries(USERS) as Array<[UserKey, (typeof USERS)[UserKey]]>) {
    const c = createClient(supabaseUrl!, publishableKey!, { auth: noPersist });
    const signed = await c.auth.signInWithPassword({ email: u.email, password: PASSWORD });
    if (signed.error) throw new Error(`${key} sign-in failed`);
    const enrolled = await c.auth.mfa.enroll({ factorType: 'totp', friendlyName: `qfland-${key}-${Date.now()}` });
    if (enrolled.error) throw new Error(`${key} TOTP enrolment failed`);
    const verified = await c.auth.mfa.challengeAndVerify({ factorId: enrolled.data.id, code: await totpCode(enrolled.data.totp.secret) });
    if (verified.error) throw new Error(`${key} TOTP verification failed`);
    secrets[key] = enrolled.data.totp.secret;
    await c.auth.signOut({ scope: 'local' });
  }
  return secrets;
}

/** SYNTHETIC FIXTURE STEP: a flight-only Deal confirmed through the booking commands (as flight-flow seedBooking). */
async function seedFlightDeal(stamp: number): Promise<{ dealId: string; dealRef: string }> {
  const S = USERS.sales.id;
  const dealRef = `QFL-${stamp}`;
  const dealId = await db(async (c) => (await c.query<{ id: string }>(
    `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id, is_synthetic)
     select b.legal_entity_id, b.id, $1, 'E2E desk landing deal (synthetic)', $2, true
     from public.branches b join public.legal_entities e on e.id = b.legal_entity_id where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL' returning id`,
    [dealRef, S])).rows[0]!.id);
  const before = await db(async (c) => (await c.query<{ on: boolean }>('select service_items_enabled as on from public.workflow_settings where id')).rows[0]!.on);
  await db((c) => c.query('update public.workflow_settings set service_items_enabled = true where id'));
  try {
    const opened = await asUser<{ versionId: string; rowVersion: number }>(S, 'select public.booking_open_draft($1) as r', [dealId]);
    const v = opened.versionId;
    const added = await asUser<{ rowVersion: number; itemId: string }>(S, 'select public.service_item_add($1, $2, $3, $4::jsonb, $5::bigint, $6) as r',
      [v, opened.rowVersion, 'flight', JSON.stringify(FLIGHT), '99999999', randomUUID()]);
    let rv = added.rowVersion;
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.deal_travellers_save($1, $2, $3::jsonb) as r', [dealId, rv, JSON.stringify(TRAVELLERS)])).rowVersion;
    const nullFacts = { hotelName: null, city: null, checkIn: null, checkOut: null, rooms: null, roomType: null, mealPlan: null, adults: null, children: null,
      inclusions: null, specialRequests: null, purchaseBudgetPaise: null };
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_save_draft($1, $2, $3::jsonb, $4::bigint, true) as r', [v, rv, JSON.stringify(nullFacts), SELLING_PAISE])).rowVersion;
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_trip_save($1, $2, $3::jsonb) as r',
      [v, rv, JSON.stringify({ destination: 'Synthetic City, Delhi', scope: 'domestic', start: TRIP_DATE, end: TRIP_DATE })])).rowVersion;
    const billing = await db(async (c) => (await c.query<{ row_version: number }>('select row_version from public.customer_billing_profiles where deal_id = $1', [dealId])).rows[0]);
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_customer_save($1, $2, $3::jsonb, $4::jsonb, $5, $6) as r', [v, rv,
      JSON.stringify({ contactName: 'Synthetic Contact', mobile: '9876500012', email: 'contact.qfland@example.test', contactConfirmed: true, bookingFor: 'individual', payerDifferent: false, payerName: null }),
      billing ? null : JSON.stringify({ billingName: 'Synthetic Billing Name', addressLine1: '1 Synthetic Road', addressLine2: null, city: 'Jodhpur', stateCode: '08', postalCode: '342001', gstin: null }),
      0, randomUUID()])).rowVersion;
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.service_item_travellers_save($1, $2, $3, $4::integer[]) as r', [added.itemId, v, rv, [1]])).rowVersion;
    await asUser(S, 'select public.booking_instalments_save($1, $2, $3::jsonb) as r',
      [v, rv, JSON.stringify([{ seq: 1, label: 'Full payment', amountPaise: SELLING_PAISE, dueDate: istToday(1) }])]);
    const idProof = fakePdf();
    const begun = await asUser<{ fileId: string; objectPath: string }>(S, 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7) as r',
      [dealId, 1, randomUUID(), 'id-proof-1.pdf', 'application/pdf', idProof.byteLength, sha()]);
    await putObject('traveller-id-proofs', begun.objectPath, idProof, 'application/pdf');
    await asUser(S, 'select public.traveller_id_proof_finish($1, true) as r', [begun.fileId]);
    const proof = fakePdf();
    const ev = await asUser<{ evidenceId: string; objectPath: string }>(S, 'select public.booking_begin_evidence($1, $2, $3, $4, $5, $6) as r',
      [v, 'acceptance_message', 'acceptance.pdf', 'application/pdf', proof.byteLength, sha()]);
    await putObject('booking-evidence', ev.objectPath, proof, 'application/pdf');
    await asUser(S, 'select public.booking_finish_evidence($1, true) as r', [ev.evidenceId]);
    const ready = await asUser<{ issues: string[]; contentHash: string }>(S, 'select public.booking_readiness($1) as r', [v]);
    expect(ready.issues, 'synthetic booking is ready to confirm').toEqual([]);
    await asUser(S, 'select public.booking_confirm($1, $2) as r', [v, ready.contentHash]);
    return { dealId, dealRef };
  } finally {
    await db((c) => c.query('update public.workflow_settings set service_items_enabled = $1 where id', [before]));
  }
}

test.describe('Desk counts (QF): a Flight person with one held task lands on it from Home', () => {
  test.skip(!configured, 'Real local Supabase stack not configured (TEST_DATABASE_URL, Supabase URL and keys).');

  test('Home row opens the Flight queue on My tasks with the held Deal; ?show=not_taken still opens New tasks', async ({ browser }) => {
    test.setTimeout(300_000);
    const secrets = await prepareUsers();
    const deal = await seedFlightDeal(Date.now());
    // The Flight person takes the Deal's flight (the same command the queue's Take button calls).
    await asUser(USERS.flight.id, 'select public.flight_group_claim($1, $2) as r', [deal.dealId, randomUUID()]);
    const held = await db(async (c) => (await c.query<{ n: number }>(
      `select count(*)::int as n from public.fulfilment_tasks
       where deal_id = $1 and department = 'flight' and status = 'in_progress' and assignee_user_id = $2`,
      [deal.dealId, USERS.flight.id])).rows[0]!.n);
    expect(held, 'the Flight person holds the flight').toBe(1);

    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    try {
      const page = await context.newPage();
      await signInViaUi(page, USERS.flight.email, PASSWORD);
      await challengeViaUi(page, secrets.flight);
      await expect(page).toHaveURL(/\/app(\/|$|\?)/);
      await page.goto('/app');

      const needs = page.getByRole('region', { name: 'What needs you', exact: true });
      const row = needs.locator('tbody tr', { hasText: 'My Flight tasks' });
      await expect(row).toHaveCount(1);
      await row.getByRole('link').click();

      await expect(page).toHaveURL(/\/app\/flight\?show=mine$/);
      const tabs = page.getByRole('navigation', { name: 'Flight task filters' });
      await expect(tabs.getByRole('link', { name: /^My tasks/ })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('row').filter({ hasText: deal.dealRef })).toHaveCount(1);

      // Old address: New tasks by name; the held Deal is not on it.
      await page.goto('/app/flight?show=not_taken');
      await expect(tabs.getByRole('link', { name: /^New tasks/ })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('row').filter({ hasText: deal.dealRef })).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
});
