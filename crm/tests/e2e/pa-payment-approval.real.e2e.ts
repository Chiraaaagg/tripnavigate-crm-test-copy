import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type pg from 'pg';
import { challengeViaUi, signInViaUi, totpCode, withDb } from '../helpers/browser-journey';
import { isLoopbackDatabaseUrl, isLoopbackUrl } from '../helpers/test-env.mjs';

/**
 * Payment approval (issues batch 3, contract-batch3-payments.md section 10.4,
 * lead): the real journey against a disposable local Supabase stack served by
 * the production build.
 *
 *   1. SYNTHETIC FIXTURE STEPS: run-tagged synthetic staff (Sales, Purchase,
 *      two Accounts people, a branch Manager); a Deal with two confirmed
 *      hotels whose package Accounts approved; Purchase holds both tasks with
 *      a final rate from one supplier (no bank details yet) and has sent the
 *      booking requests. The three switches (payments made tracking, one
 *      approval per package, supplier payment approval) are On for this run
 *      and restored afterwards.
 *   2. Purchase (browser) asks for a deposit on the first hotel; the second
 *      hotel's deposit is asked through the same database command.
 *   3. The branch Manager (browser) approves both under Approvals > Supplier
 *      payments.
 *   4. Accounts A sees "Bank details to check" and nothing it can record yet.
 *   5. Purchase types the supplier's bank details on the supplier page.
 *   6. Accounts A checks them, downloads the file (text/csv with the request
 *      numbers), ticks the two requests and records them in one action.
 *   7. Purchase sees "Paid on" on the request and the payment under Payments
 *      made, with no proof link.
 *   8. Approval Off (Super Admin, through the setter): a request already
 *      waiting still finishes (Manager approves, Accounts records); then the
 *      Accounts page closes.
 *
 * Synthetic data only, loopback hosts only. Skips without a real stack;
 * fails (never skips) when REQUIRE_REAL_STACK=1 and anything is missing.
 */

const databaseUrl = process.env.TEST_DATABASE_URL;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_PUBLISHABLE_KEY;
const secretKey = process.env.SUPABASE_SECRET_KEY;
const configured = Boolean(databaseUrl && supabaseUrl && publishableKey && secretKey);

if (process.env.REQUIRE_REAL_STACK === '1' && !configured) {
  throw new Error('REQUIRE_REAL_STACK=1 but TEST_DATABASE_URL, the Supabase URL, publishable key or secret key is missing: the payment approval journey must run, not skip.');
}
if (configured && (!isLoopbackUrl(supabaseUrl) || !isLoopbackDatabaseUrl(databaseUrl))) {
  throw new Error('The payment approval journey runs only against a loopback Supabase stack and database.');
}

const shotDir = process.env.PA_FLOW_SHOTS ?? 'test-results/real-journey/pa-payment-approval';
const noPersist = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } as const;
/** A fresh synthetic password per run (test value generated here; never printed). */
const PASSWORD = `E2e-${randomUUID()}-Pw1`;

const USERS = {
  sales: { id: 'a0000000-0000-4000-8000-0000000007a1', email: 'e2e.paflow.sales@example.test', name: 'E2E PA Sales', role: 'sales', branch: 'DEL' },
  purchase: { id: 'a0000000-0000-4000-8000-0000000007a2', email: 'e2e.paflow.purchase@example.test', name: 'E2E PA Purchase', role: 'purchase', branch: 'JDH' },
  accA: { id: 'a0000000-0000-4000-8000-0000000007a3', email: 'e2e.paflow.accounts.a@example.test', name: 'E2E PA Accounts A', role: 'accounts', branch: 'JDH' },
  accB: { id: 'a0000000-0000-4000-8000-0000000007a4', email: 'e2e.paflow.accounts.b@example.test', name: 'E2E PA Accounts B', role: 'accounts', branch: 'DEL' },
  manager: { id: 'a0000000-0000-4000-8000-0000000007a5', email: 'e2e.paflow.manager@example.test', name: 'E2E PA Manager', role: 'manager', branch: 'DEL' },
} as const;
type UserKey = keyof typeof USERS;

/** The fixture Super Admin (Synthetic Admin Jodhpur); changes switches through the audited setter. */
const SUPER_ID = 'a0000000-0000-4000-8000-000000000007';
const SWITCH_REASON = 'Synthetic: payment approval real journey (local stack)';

const BUDGET_PAISE = '10000000';
const SELLING_PAISE = '45678901';
const RATE_PAISE = '8000000'; // final rate per hotel, ₹80,000
const DEPOSIT_RUPEES = 25000; // asked in the browser on hotel 1
const SECOND_PAISE = '3000000'; // hotel 2 deposit, ₹30,000 (fixture)
const LATE_PAISE = '1000000'; // hotel 1 second deposit, waiting when approval goes Off, ₹10,000
const IFSC = 'SYNB0000001';
/** "Paid on" in the Record dialog: yesterday (UTC), today or earlier in India too. */
const PAID_ON = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const ACCOUNT = '000123456789';

const HOTEL = {
  hotelName: 'E2E PA Palace',
  city: 'Synthetic City',
  checkIn: '2026-12-20',
  checkOut: '2026-12-23',
  rooms: 1,
  adults: 2,
  roomType: 'Synthetic Deluxe',
  mealPlan: 'Breakfast',
  children: 0,
  inclusions: null,
  specialRequests: null,
};
const TRAVELLERS = [
  { fullName: 'Synthetic Traveller One', type: 'adult', seq: 1 },
  { fullName: 'Synthetic Traveller Two', type: 'adult', seq: 2 },
];

// ---------------------------------------------------------------------------
// Result log
// ---------------------------------------------------------------------------

const results: Array<{ step: string; ok: boolean; detail: string }> = [];
let shotNo = 0;
async function shot(page: Page, name: string) {
  shotNo += 1;
  await page.screenshot({ path: join(shotDir, `${String(shotNo).padStart(2, '0')}-${name}.png`), fullPage: true });
}
async function stepRun(name: string, fn: () => Promise<void>) {
  await test.step(name, async () => {
    try {
      await fn();
      results.push({ step: name, ok: true, detail: 'passed' });
    } catch (error) {
      results.push({ step: name, ok: false, detail: (error as Error).message.replace(/\u001b\[[0-9;]*m/g, '').split('\n').slice(0, 6).join(' ').slice(0, 600) });
      throw error;
    }
  });
}

// ---------------------------------------------------------------------------
// Synthetic fixture steps (local stack only)
// ---------------------------------------------------------------------------

const db = <T>(fn: (client: pg.Client) => Promise<T>) => withDb(databaseUrl!, fn);
const admin = () => createClient(supabaseUrl!, secretKey!, { auth: noPersist });

/** Runs one statement as `userId` the way PostgREST does (aal2 claims, role authenticated), committed. */
async function asUser<T = unknown>(userId: string, sql: string, params: unknown[] = []): Promise<T> {
  return db(async (client) => {
    await client.query('begin');
    try {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        sub: userId, role: 'authenticated', aal: 'aal2', aud: 'authenticated', iat: now, exp: now + 900,
        amr: [{ method: 'password', timestamp: now - 30 }, { method: 'totp', timestamp: now - 30 }],
      };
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
const fakePdf = (size = 2048): Uint8Array<ArrayBuffer> => {
  const head = Buffer.from('%PDF-1.4\n% synthetic test file\n');
  const out = new Uint8Array(new ArrayBuffer(size));
  out.fill(32);
  out.set(head, 0);
  return out;
};
const sha = () => randomBytes(32).toString('hex');

/** Synthetic staff with fixed ids: Auth user (fresh password), profile, membership, a fresh TOTP factor. */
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
      await client.query(
        `insert into public.staff_profiles (user_id, display_name, work_email, status, activated_at)
         values ($1, $2, $3, 'active', now()) on conflict (user_id) do nothing`,
        [u.id, u.name, u.email],
      );
      await client.query(
        `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
         select $1, b.legal_entity_id, b.id, $2, 'active' from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
         where e.code = 'HOLIDAY_CHACHA' and b.code = $3
           and not exists (select 1 from public.memberships m where m.user_id = $1 and m.branch_id = b.id and m.role_code = $2)`,
        [u.id, u.role, u.branch],
      );
    }
    await client.query('delete from auth.mfa_factors where user_id = any($1::uuid[])', [Object.values(USERS).map((u) => u.id)]);
  });
  const secrets = {} as Record<UserKey, string>;
  for (const [key, u] of Object.entries(USERS) as Array<[UserKey, (typeof USERS)[UserKey]]>) {
    const c = createClient(supabaseUrl!, publishableKey!, { auth: noPersist });
    const signed = await c.auth.signInWithPassword({ email: u.email, password: PASSWORD });
    if (signed.error) throw new Error(`${key} sign-in failed (${signed.error.status ?? 'no status'})`);
    const enrolled = await c.auth.mfa.enroll({ factorType: 'totp', friendlyName: `paflow-${key}-${Date.now()}` });
    if (enrolled.error) throw new Error(`${key} TOTP enrolment failed`);
    const verified = await c.auth.mfa.challengeAndVerify({ factorId: enrolled.data.id, code: await totpCode(enrolled.data.totp.secret) });
    if (verified.error) throw new Error(`${key} TOTP verification failed`);
    secrets[key] = enrolled.data.totp.secret;
    await c.auth.signOut({ scope: 'local' });
  }
  return secrets;
}

interface Seeded {
  dealId: string;
  dealRef: string;
  versionId: string;
  tasks: [string, string];
  supplier: { id: string; name: string };
}

/** SYNTHETIC FIXTURE STEP: the Sales owner confirms two hotels through the booking commands (service items). */
async function seedConfirmedHotels(stamp: number): Promise<Omit<Seeded, 'supplier'>> {
  const S = USERS.sales.id;
  const dealRef = `PA-${stamp}`;
  const dealId = await db(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id, is_synthetic)
       select b.legal_entity_id, b.id, $1, 'E2E payment approval deal (synthetic)', $2, true
       from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
       where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL' returning id`,
      [dealRef, S],
    );
    return rows[0]!.id;
  });
  const before = await db(async (c) => (await c.query<{ on: boolean }>('select service_items_enabled as on from public.workflow_settings where id')).rows[0]!.on);
  await db((c) => c.query('update public.workflow_settings set service_items_enabled = true where id'));
  try {
    const opened = await asUser<{ versionId: string; rowVersion: number }>(S, 'select public.booking_open_draft($1) as r', [dealId]);
    let rv = opened.rowVersion;
    const v = opened.versionId;
    for (const name of [HOTEL.hotelName, `${HOTEL.hotelName} Annexe`]) {
      rv = (await asUser<{ rowVersion: number }>(S, 'select public.service_item_add($1, $2, $3, $4::jsonb, $5::bigint, $6) as r',
        [v, rv, 'hotel', JSON.stringify({ ...HOTEL, hotelName: name }), BUDGET_PAISE, randomUUID()])).rowVersion;
    }
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.deal_travellers_save($1, $2, $3::jsonb) as r', [dealId, rv, JSON.stringify(TRAVELLERS)])).rowVersion;
    const nullFacts = { hotelName: null, city: null, checkIn: null, checkOut: null, rooms: null, roomType: null, mealPlan: null, adults: null, children: null, inclusions: null, specialRequests: null, purchaseBudgetPaise: null };
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_save_draft($1, $2, $3::jsonb, $4::bigint, true) as r', [v, rv, JSON.stringify(nullFacts), SELLING_PAISE])).rowVersion;
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_trip_save($1, $2, $3::jsonb) as r',
      [v, rv, JSON.stringify({ destination: 'Synthetic City, Rajasthan', scope: 'domestic', start: '2026-12-20', end: '2026-12-23' })])).rowVersion;
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_customer_save($1, $2, $3::jsonb, $4::jsonb, $5, $6) as r', [
      v, rv,
      JSON.stringify({ contactName: 'Synthetic Contact', mobile: '9876500012', email: 'contact.pa@example.test', contactConfirmed: true, bookingFor: 'individual', payerDifferent: false, payerName: null }),
      JSON.stringify({ billingName: 'Synthetic Billing Name', addressLine1: '1 Synthetic Road', addressLine2: null, city: 'Jodhpur', stateCode: '08', postalCode: '342001', gstin: null }),
      0, randomUUID(),
    ])).rowVersion;
    const items = await db(async (c) => (await c.query<{ id: string }>(
      `select i.id from public.service_items i join public.service_item_facts f on f.service_item_id = i.id where f.booking_version_id = $1`, [v])).rows);
    for (const item of items) {
      rv = (await asUser<{ rowVersion: number }>(S, 'select public.service_item_travellers_save($1, $2, $3, $4::integer[]) as r', [item.id, v, rv, [1, 2]])).rowVersion;
    }
    rv = (await asUser<{ rowVersion: number }>(S, 'select public.booking_instalments_save($1, $2, $3::jsonb) as r',
      [v, rv, JSON.stringify([{ seq: 1, label: 'Full payment', amountPaise: SELLING_PAISE, dueDate: '2026-12-01' }])])).rowVersion;
    for (const seq of [1, 2]) {
      const bytes = fakePdf();
      const begun = await asUser<{ fileId: string; objectPath: string }>(S, 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7) as r',
        [dealId, seq, randomUUID(), `id-proof-${seq}.pdf`, 'application/pdf', bytes.byteLength, sha()]);
      await putObject('traveller-id-proofs', begun.objectPath, bytes, 'application/pdf');
      await asUser(S, 'select public.traveller_id_proof_finish($1, true) as r', [begun.fileId]);
    }
    const proof = fakePdf();
    const ev = await asUser<{ evidenceId: string; objectPath: string }>(S, 'select public.booking_begin_evidence($1, $2, $3, $4, $5, $6) as r',
      [v, 'acceptance_message', 'acceptance.pdf', 'application/pdf', proof.byteLength, sha()]);
    await putObject('booking-evidence', ev.objectPath, proof, 'application/pdf');
    await asUser(S, 'select public.booking_finish_evidence($1, true) as r', [ev.evidenceId]);
    const ready = await asUser<{ issues: string[]; contentHash: string }>(S, 'select public.booking_readiness($1) as r', [v]);
    expect(ready.issues, 'synthetic booking is ready to confirm').toEqual([]);
    await asUser(S, 'select public.booking_confirm($1, $2) as r', [v, ready.contentHash]);
    const tasks = await db(async (c) => (await c.query<{ id: string }>(
      `select t.id from public.fulfilment_tasks t where t.deal_id = $1 and t.department = 'purchase' and t.service_purpose = 'hotel' order by t.created_at, t.id`,
      [dealId])).rows.map((r) => r.id));
    expect(tasks, 'two hotel tasks').toHaveLength(2);
    return { dealId, dealRef, versionId: v, tasks: [tasks[0]!, tasks[1]!] };
  } finally {
    await db((c) => c.query('update public.workflow_settings set service_items_enabled = $1 where id', [before]));
  }
}

/**
 * SYNTHETIC FIXTURE STEP: Accounts A approves the package once; Purchase creates one supplier (no bank
 * details), takes both tasks, sets the final rate from that supplier and sends the booking requests.
 */
async function seedPurchaseReady(seeded: Omit<Seeded, 'supplier'>, stamp: number): Promise<Seeded['supplier']> {
  const review = await db(async (c) => (await c.query<{ row_version: number }>(
    'select row_version from public.accounts_booking_reviews where booking_version_id = $1', [seeded.versionId])).rows[0]);
  await asUser(USERS.accA.id, 'select public.accounts_review_approve($1, $2, $3) as r', [seeded.versionId, review?.row_version ?? 0, randomUUID()]);
  const entityId = await db(async (c) => (await c.query<{ id: string }>(`select id from public.legal_entities where code = 'HOLIDAY_CHACHA'`)).rows[0]!.id);
  const name = `E2E PA Stays ${stamp}`;
  const { supplierId } = await asUser<{ supplierId: string }>(USERS.purchase.id, 'select public.supplier_create($1, $2::jsonb) as r', [
    entityId,
    JSON.stringify({ name, serviceTypes: ['hotel'], city: 'Synthetic City', contactName: 'Synthetic Desk', contactPhone: null, contactEmail: `desk.pa.${stamp}@example.test`, paymentTerms: null }),
  ]);
  for (const task of seeded.tasks) {
    const P = USERS.purchase.id;
    await asUser(P, 'select public.purchase_task_claim($1) as r', [task]);
    const { quoteId } = await asUser<{ quoteId: string }>(P, 'select public.purchase_quote_add($1, $2, $3::jsonb) as r', [task, randomUUID(), JSON.stringify({
      supplierId, hotelName: HOTEL.hotelName, roomType: null, mealPlan: null, quotedCostPaise: RATE_PAISE, holdUntil: null, cancellationTerms: null })]);
    await asUser(P, 'select public.purchase_cost_propose($1, $2, $3, $4::bigint, $5::date, $6, $7) as r', [task, quoteId, 0, RATE_PAISE, null, null, randomUUID()]);
    await asUser(P, 'select public.purchase_booking_request_send($1, $2, $3, $4::text[], $5, $6, $7) as r',
      [task, 1, `desk.pa.${stamp}@example.test`, [], 'Booking request · PA · Synthetic', 'Synthetic body.', randomUUID()]);
  }
  return { id: supplierId, name };
}

const askFields = (amountPaise: string) => JSON.stringify({ expectedCostVersionNo: 1, part: 'deposit', amountPaise, dueDate: null, note: null });

// ---------------------------------------------------------------------------
// Browser helpers
// ---------------------------------------------------------------------------

interface Session {
  context: BrowserContext;
  page: Page;
}

async function signIn(browser: Browser, key: UserKey, secret: string): Promise<Session> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true });
  const page = await context.newPage();
  await signInViaUi(page, USERS[key].email, PASSWORD);
  await challengeViaUi(page, secret);
  await expect(page).toHaveURL(/\/app(\/|$|\?)/);
  return { context, page };
}

const workUrl = (taskId: string) => `/app/purchase/${taskId}?tab=work`;
const supplierUrl = (supplierId: string) => `/app/purchase/suppliers/${supplierId}?tab=details`;
const requestsCard = (page: Page) => page.getByRole('region', { name: 'Payment requests', exact: true });
const paymentsMade = (page: Page) => page.getByRole('region', { name: 'Payments made', exact: true });
const bankCard = (page: Page) => page.getByRole('region', { name: 'Bank details', exact: true });

async function refOf(requestId: string): Promise<string> {
  return db(async (c) => (await c.query<{ ref: string }>('select ref_no as ref from public.supplier_payment_requests where id = $1', [requestId])).rows[0]!.ref);
}
async function statusOf(requestId: string): Promise<string> {
  return db(async (c) => (await c.query<{ s: string }>('select status as s from public.supplier_payment_requests where id = $1', [requestId])).rows[0]!.s);
}

// ---------------------------------------------------------------------------
// The journey
// ---------------------------------------------------------------------------

test.describe('Supplier payment approval: real journey (issues batch 3)', () => {
  test.skip(!configured, 'Real local Supabase stack not configured (TEST_DATABASE_URL, Supabase URL and keys).');

  test('ask, approve, bank details, check, download, record two in one action, paid; approval Off drains', async ({ browser }) => {
    test.setTimeout(900_000);
    mkdirSync(shotDir, { recursive: true });
    const stamp = Date.now();
    const contexts: BrowserContext[] = [];
    let switchesBefore: { pkg: boolean; pay: boolean; approval: boolean } | undefined;
    let seeded!: Seeded;
    let secrets!: Record<UserKey, string>;
    let P!: Session;
    let M!: Session;
    let A!: Session;
    const req: { first?: string; second?: string; late?: string } = {};

    try {
      await stepRun('1 · fixture: staff, two hotels with an approved package, final rates, approval On', async () => {
        switchesBefore = await db(async (c) => (await c.query<{ pkg: boolean; pay: boolean; approval: boolean }>(
          'select package_single_approval as pkg, payments_tracking as pay, supplier_payment_approval as approval from public.workflow_settings where id')).rows[0]);
        expect(switchesBefore, 'workflow settings row').toBeDefined();
        secrets = await prepareUsers();
        // Runs alone too (targeted rerun, or a seed with the declutter switches Off): turn the two switches the
        // approval needs On through the audited setter; the cleanup puts them back.
        for (const [key, on] of [['package_single_approval', switchesBefore!.pkg], ['payments_tracking', switchesBefore!.pay]] as const) {
          if (!on) await asUser(SUPER_ID, 'select public.admin_set_workflow_setting($1, $2, $3) as r', [key, true, SWITCH_REASON]);
        }
        // Supplier payment approval On through the audited setter (needs the two switches above On).
        await asUser(SUPER_ID, 'select public.admin_set_workflow_setting($1, $2, $3) as r', ['supplier_payment_approval', true, SWITCH_REASON]);
        const booked = await seedConfirmedHotels(stamp);
        const supplier = await seedPurchaseReady(booked, stamp);
        seeded = { ...booked, supplier };
        const card = await asUser<{ approvalOn: boolean; canAsk: boolean }>(USERS.purchase.id, 'select public.supplier_payment_requests_for_task($1) as r', [seeded.tasks[0]]);
        expect(card).toMatchObject({ approvalOn: true, canAsk: true });
      });

      await stepRun('2 · Purchase asks for a deposit (browser); the second hotel deposit is asked by command', async () => {
        P = await signIn(browser, 'purchase', secrets.purchase);
        contexts.push(P.context);
        const page = P.page;
        await page.goto(workUrl(seeded.tasks[0]));
        const card = requestsCard(page);
        await expect(card).toBeVisible();
        await expect(card).toContainText('No payment asked for yet.');
        // Purchase records nothing directly while approval is On.
        await expect(paymentsMade(page).getByRole('button', { name: 'Record a payment made' })).toHaveCount(0);
        await card.getByRole('button', { name: 'Ask for payment' }).click();
        const drawer = page.getByRole('dialog', { name: 'Ask for payment' });
        await expect(drawer).toBeVisible();
        await drawer.getByLabel(/^Part/).selectOption('deposit');
        await drawer.getByLabel(/^Amount/).fill(String(DEPOSIT_RUPEES));
        await drawer.getByRole('button', { name: 'Send to the branch Manager' }).click();
        // The drawer shows the confirmation while open, and the card keeps it in its own live region after the
        // refresh. While the (modal) drawer is open the rest of the page is aria-hidden, so the card is found by
        // its id here, not by its role.
        await expect(drawer).toContainText('Sent to the branch Manager. Nothing is paid yet.', { timeout: 30_000 });
        await expect(page.locator('#payment-requests [data-slot="requests-done"]')).toContainText('Sent to the branch Manager. Nothing is paid yet.');
        await page.keyboard.press('Escape');
        await expect(drawer).toHaveCount(0);
        await expect(card.locator('[data-slot="requests-done"]')).toContainText('Sent to the branch Manager. Nothing is paid yet.');
        await page.reload();
        await expect(requestsCard(page)).toContainText('Waiting for the branch Manager');
        await shot(page, 'purchase-asked');
        req.first = await db(async (c) => (await c.query<{ id: string }>(
          `select id from public.supplier_payment_requests where task_id = $1 and approval_flow and status = 'pending'`, [seeded.tasks[0]])).rows[0]!.id);
        const second = await asUser<{ id: string }>(USERS.purchase.id, 'select public.supplier_payment_request_create($1, $2::jsonb, $3) as r',
          [seeded.tasks[1], askFields(SECOND_PAISE), randomUUID()]);
        req.second = second.id;
      });

      await stepRun('3 · the branch Manager approves both under Approvals > Supplier payments', async () => {
        M = await signIn(browser, 'manager', secrets.manager);
        contexts.push(M.context);
        const page = M.page;
        await page.goto('/app/approvals');
        // The group section (its name adds the count, and its table's scroll region is also "Supplier payments").
        const group = page.locator('section[data-group="supplier_payments"]');
        await expect(group).toBeVisible();
        for (const id of [req.first!, req.second!]) {
          const last = id === req.second;
          const ref = await refOf(id);
          await expect(group).toContainText(ref);
          await group.getByRole('button', { name: new RegExp(`^Approve\\W+${ref}$`) }).click();
          // The group lists pending requests only: once approved, the row leaves the page on the refresh. While
          // the group still has work it keeps the done message in its own live region (review fix) and focus moves
          // to its heading; after the last one the group leaves the page like the other Approvals groups.
          await expect.poll(() => statusOf(id), { timeout: 30_000 }).toBe('approved');
          await expect(group.getByRole('button', { name: new RegExp(`^Approve\\W+${ref}$`) })).toHaveCount(0, { timeout: 30_000 });
          if (last) {
            await expect(group).toHaveCount(0, { timeout: 30_000 });
          } else {
            await expect(group.locator('[data-slot="supplier-payments-done"]')).toContainText('Payment approved. Accounts pays the supplier and records it.');
            await expect(group.getByRole('heading', { name: /^Supplier payments/ })).toBeFocused();
          }
        }
        await shot(page, 'manager-approved');
      });

      await stepRun('4 · Accounts sees "Bank details to check"; nothing can be recorded yet', async () => {
        A = await signIn(browser, 'accA', secrets.accA);
        contexts.push(A.context);
        const page = A.page;
        await page.goto('/app/accounts/supplier-payments');
        await expect(page.getByRole('heading', { level: 1, name: 'Supplier payments' })).toBeVisible();
        await expect(page.locator('main')).toContainText('No bank details yet');
        await expect(page.getByRole('button', { name: /^Record \d+ payments?$/ })).toHaveCount(0);
        await shot(page, 'accounts-bank-missing');
      });

      await stepRun('5 · Purchase types the supplier bank details', async () => {
        const page = P.page;
        await page.goto(supplierUrl(seeded.supplier.id));
        const card = bankCard(page);
        await expect(card).toBeVisible();
        await expect(card).toContainText('No bank details yet.');
        await card.getByRole('button', { name: 'Add bank details' }).click();
        const form = page.getByRole('dialog', { name: 'Add bank details' });
        await form.getByLabel('Account holder name').fill('E2E PA Stays');
        await form.getByLabel('Bank name').fill('Synthetic Bank');
        await form.getByLabel('IFSC').fill(IFSC);
        await form.getByLabel('Account number', { exact: true }).fill(ACCOUNT);
        await form.getByLabel('Account number again').fill(ACCOUNT);
        await form.getByRole('button', { name: 'Save bank details' }).click();
        await expect(page.getByText('Bank details saved. Accounts will check them.')).toBeVisible({ timeout: 30_000 });
        await page.reload();
        await expect(bankCard(page)).toContainText('To check by Accounts');
        // Purchase sees the number masked, never in full.
        await expect(bankCard(page)).not.toContainText(ACCOUNT);
        await shot(page, 'purchase-bank-typed');
      });

      await stepRun('6 · Accounts checks the bank details, downloads the file and records both payments in one action', async () => {
        const page = A.page;
        await page.goto('/app/accounts/supplier-payments');
        await expect(page.locator('main')).toContainText('Bank details to check');
        await page.goto(supplierUrl(seeded.supplier.id));
        const card = bankCard(page);
        await expect(card).toContainText(ACCOUNT);
        await card.getByRole('button', { name: 'Mark as checked' }).click();
        const confirm = page.getByRole('alertdialog', { name: 'Mark these bank details as checked?' });
        await confirm.getByRole('button', { name: 'Mark as checked' }).click();
        await expect(page.getByText('Bank details checked.')).toBeVisible({ timeout: 30_000 });

        const refs = [await refOf(req.first!), await refOf(req.second!)];
        // Download for Excel: a CSV with both request numbers.
        const csv = await A.context.request.get('/app/accounts/supplier-payments/export');
        expect(csv.status()).toBe(200);
        expect(csv.headers()['content-type']).toMatch(/^text\/csv/);
        const body = await csv.text();
        for (const ref of refs) expect(body, ref).toContain(ref);

        await page.goto('/app/accounts/supplier-payments');
        for (const ref of refs) await page.getByRole('checkbox', { name: `Select ${ref}` }).check();
        await page.getByRole('button', { name: 'Record 2 payments' }).click();
        const dialog = page.getByRole('dialog', { name: 'Record 2 payments' });
        await expect(dialog).toBeVisible();
        for (const row of [1, 2]) {
          const set = dialog.locator(`fieldset[data-row="${row}"]`);
          // "Paid on" starts empty (the person types the day it was paid): yesterday is valid in every time zone.
          await set.getByLabel('Paid on').fill(PAID_ON);
          await set.getByLabel('Paid by').selectOption('bank_transfer');
          await set.getByLabel(/^Bank reference/).fill(`SYNUTRPA${stamp}${row}`);
        }
        await dialog.getByRole('button', { name: 'Record 2 payments' }).click();
        await expect(page.getByText('2 payments recorded.')).toBeVisible({ timeout: 30_000 });
        for (const id of [req.first!, req.second!]) await expect.poll(() => statusOf(id), { timeout: 30_000 }).toBe('paid');
        await page.goto('/app/accounts/supplier-payments?tab=paid');
        for (const ref of refs) await expect(page.locator('main')).toContainText(ref);
        await shot(page, 'accounts-paid');
      });

      await stepRun('7 · Purchase sees "Paid on" and the payment under Payments made, with no proof link', async () => {
        const page = P.page;
        await page.goto(workUrl(seeded.tasks[0]));
        await expect(requestsCard(page)).toContainText(/Paid on /);
        const made = paymentsMade(page);
        await expect(made).toContainText(await refOf(req.first!));
        await expect(made.locator('a[href^="/app/purchase/files/payment-made/"]')).toHaveCount(0);
        await shot(page, 'purchase-paid');
      });

      await stepRun('8 · approval Off: a request already waiting still finishes; then the Accounts page closes', async () => {
        const late = await asUser<{ id: string }>(USERS.purchase.id, 'select public.supplier_payment_request_create($1, $2::jsonb, $3) as r',
          [seeded.tasks[0], askFields(LATE_PAISE), randomUUID()]);
        req.late = late.id;
        await asUser(SUPER_ID, 'select public.admin_set_workflow_setting($1, $2, $3) as r', ['supplier_payment_approval', false, SWITCH_REASON]);
        const ref = await refOf(req.late);

        // Purchase can no longer ask; the waiting request is still listed.
        await P.page.goto(workUrl(seeded.tasks[0]));
        await expect(requestsCard(P.page)).toContainText(ref);
        await expect(requestsCard(P.page)).toContainText('New payment requests are switched off. The requests below still finish.');

        // The Manager still approves it.
        await M.page.goto('/app/approvals');
        const group = M.page.locator('section[data-group="supplier_payments"]');
        await group.getByRole('button', { name: new RegExp(`^Approve\\W+${ref}$`) }).click();
        await expect.poll(() => statusOf(req.late!), { timeout: 30_000 }).toBe('approved');

        // Accounts still records it, one row this time.
        await A.page.goto('/app/accounts/supplier-payments');
        const row = A.page.getByRole('row').filter({ hasText: ref });
        await row.getByRole('button', { name: /^Record payment/ }).click();
        const dialog = A.page.getByRole('dialog', { name: 'Record payment' });
        await dialog.getByLabel('Paid on').fill(PAID_ON);
        await dialog.getByLabel('Paid by').selectOption('bank_transfer');
        await dialog.getByLabel(/^Bank reference/).fill(`SYNUTRPA${stamp}9`);
        await dialog.getByRole('button', { name: 'Record payment' }).click();
        // The last live payment with approval Off closes the page: it keeps the confirmation (no refresh to
        // "not found" mid-action) and says it has closed; a fresh visit answers "not found" (below).
        await expect(A.page.getByText('Payment recorded.', { exact: true })).toBeVisible({ timeout: 30_000 });
        await expect(A.page.getByText('Nothing is left to pay, so this page has closed.')).toBeVisible();
        await expect.poll(() => statusOf(req.late!), { timeout: 30_000 }).toBe('paid');

        // Nothing is live any more: the page answers "not found" again.
        await A.page.goto('/app/accounts/supplier-payments');
        await expect(A.page.getByText('Page not found', { exact: true })).toBeVisible();
        await shot(A.page, 'accounts-closed');
      });
    } finally {
      writeFileSync(join(shotDir, 'pa-payment-approval-results.json'), JSON.stringify({ stamp, deal: seeded?.dealRef ?? null, results }, null, 2));
      await Promise.all(contexts.map((c) => c.close().catch(() => undefined)));
      // A journey that stopped half-way leaves its requests live (pending or approved), and a live request keeps the
      // Accounts page and its menu link open for the journeys that run after this one (purchase-flow.real checks the
      // link is absent). Close what is still live (best effort): Purchase cancels a pending one, the Manager returns
      // an approved one.
      for (const id of [req.first, req.second, req.late]) {
        if (!id) continue;
        const row = await db(async (c) => (await c.query<{ v: number; status: string }>(
          "select row_version as v, status from public.supplier_payment_requests where id = $1 and status in ('pending', 'approved')",
          [id])).rows[0]).catch(() => undefined);
        if (row?.status === 'pending') {
          await asUser(USERS.purchase.id, 'select public.supplier_payment_request_cancel($1, $2, $3) as r', [id, row.v, randomUUID()]).catch(() => undefined);
        } else if (row?.status === 'approved') {
          await asUser(USERS.manager.id, 'select public.supplier_payment_decide($1, $2, $3, $4, $5) as r',
            [id, 'return', 'Synthetic: journey stopped before payment (cleanup).', row.v, randomUUID()]).catch(() => undefined);
        }
      }
      // Leave the stack as found: approval Off first (the setter refuses the other two Off while it is On).
      if (switchesBefore) {
        await asUser(SUPER_ID, 'select public.admin_set_workflow_setting($1, $2, $3) as r', ['supplier_payment_approval', switchesBefore.approval, SWITCH_REASON]).catch(() => undefined);
        for (const [key, on] of [['payments_tracking', switchesBefore.pay], ['package_single_approval', switchesBefore.pkg]] as const) {
          if (!on) await asUser(SUPER_ID, 'select public.admin_set_workflow_setting($1, $2, $3) as r', [key, false, SWITCH_REASON]).catch(() => undefined);
        }
      }
    }
  });
});
