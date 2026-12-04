import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  accessTokenOf,
  authCookies,
  cspRecorder,
  enrolTotpViaUi,
  expectHardenedAuthCookies,
  istToday,
  rpcAs,
  signInViaUi,
  type StoredSession,
  totpCode,
  withDb,
  writeSessionCookie,
} from '../helpers/browser-journey';
import { isLoopbackDatabaseUrl, isLoopbackUrl } from '../helpers/test-env.mjs';

/**
 * Phase 5B Milestone A section 8 (audit finding 5), declutter DC4 (build
 * contract section 8): the real Accounts browser journey, against the
 * disposable CI stack (Auth, Data API, Postgres and the private
 * finance-evidence Storage bucket) served by the production build.
 *
 * One Accounts person does the work (switches package_single_approval and
 * receipt_one_person On, as the CI seed sets them): A returns the package,
 * enters the billing details, approves the package (which marks the billing
 * details as checked), records and checks receipts with their proof in one
 * step (proof files in real private Storage: signed download, no public or
 * Sales read), records a cheque that waits for the bank and then records it
 * cleared, and replays an exact retry while a changed retry is refused. A
 * second Accounts person (B) is only needed for the company accounts (still
 * two people in the database; seeded through the database commands because
 * that page is closed) and for the cash cap race from two browsers. The
 * Deal's Sales person is refused every Accounts read and command. The cash
 * custody pages and the company accounts page cannot be opened.
 *
 * Synthetic data only: a separate synthetic finance entity and users from
 * supabase/fixtures/journeys/accounts_journey.sql, and run-tagged synthetic
 * deals and a booking created here, in the 'test' deployment environment
 * (every payment mode allowed). Local hosts only.
 *
 * Skips without a real stack; fails (never skips) when REQUIRE_REAL_STACK=1
 * and anything is missing.
 */

const fixturePassword = process.env.LOCAL_FIXTURE_PASSWORD;
const databaseUrl = process.env.TEST_DATABASE_URL;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_PUBLISHABLE_KEY;
const secretKey = process.env.SUPABASE_SECRET_KEY;
const configured = Boolean(fixturePassword && databaseUrl && supabaseUrl && publishableKey && secretKey);

if (process.env.REQUIRE_REAL_STACK === '1' && !configured) {
  throw new Error(
    'REQUIRE_REAL_STACK=1 but LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, the Supabase URL, publishable key or secret key is missing: the Accounts journey must run, not skip.',
  );
}
if (configured && (!isLoopbackUrl(supabaseUrl) || !isLoopbackDatabaseUrl(databaseUrl))) {
  throw new Error('The Accounts journey runs only against a loopback Supabase stack and database.');
}

const ENTITY_ID = 'e0000000-0000-4000-8000-0000000000f0';
const ENTITY_CODE = 'SYNTHETIC_FIN';
const BRANCH_NAME = 'Synthetic Finance Branch';
/** The branch named BRANCH_NAME (supabase/fixtures/journeys/accounts_journey.sql). */
const SYN_BRANCH_ID = 'b0000000-0000-4000-8000-0000000000f2';
/** The fixture Super Admin of scripts/seed-local.mjs (turns switches through the audited setter). */
const SEED_SUPER_ADMIN = 'a0000000-0000-4000-8000-000000000007';
const CASH_CAP_RUPEES = 49_999;
const USERS = {
  a: { id: 'a0000000-0000-4000-8000-000000000101', email: 'accounts.fin.a@example.test', name: 'Synthetic Accounts Finance A' },
  b: { id: 'a0000000-0000-4000-8000-000000000102', email: 'accounts.fin.b@example.test', name: 'Synthetic Accounts Finance B' },
  sales: { id: 'a0000000-0000-4000-8000-000000000103', email: 'sales.fin@example.test', name: 'Synthetic Sales Finance' },
} as const;
const noPersist = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } as const;
const shotDir = 'test-results/real-journey/accounts';

const db = <T>(fn: Parameters<typeof withDb<T>>[1]) => withDb(databaseUrl!, fn);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A synthetic PAN-shaped payer key unique to this run, so cash caps (per payer
 * per day, across the entity) never see an earlier run on the same stack.
 */
function runPan(tag: string, n: number): string {
  const letters = (digits: string) => [...digits].map((d) => 'ABCDEFGHIJ'[Number(d)]).join('');
  return `S${letters(tag.slice(-4, -1))}${String.fromCharCode(65 + n)}${tag.slice(-4)}Z`;
}

let shotNo = 0;
async function shot(page: Page, name: string) {
  shotNo += 1;
  await page.screenshot({ path: `${shotDir}/${String(shotNo).padStart(2, '0')}-${name}.png`, fullPage: true });
}

// ---------------------------------------------------------------------------
// Synthetic fixture steps (local stack only)
// ---------------------------------------------------------------------------

/** Auth users (fixed synthetic ids), then the journey fixture file once per database. */
async function loadAccountsFixture(fixtureFile: string) {
  // Label first: nothing (not even an Auth user) is created in a database that is not synthetic.
  await db(async (client) => {
    const { rows: env } = await client.query<{ environment: string }>('select environment from public.deployment_settings where id');
    expect(env[0]?.environment, "the Accounts journey needs the 'test' deployment environment").toBe('test');
  });
  const admin = createClient(supabaseUrl!, secretKey!, { auth: noPersist });
  for (const user of Object.values(USERS)) {
    const { error } = await admin.auth.admin.createUser({ id: user.id, email: user.email, password: fixturePassword!, email_confirm: true });
    if (error && !/already/i.test(error.message)) throw new Error(`could not create ${user.email}: ${error.message}`);
  }
  await db(async (client) => {
    const { rows: env } = await client.query<{ environment: string }>('select environment from public.deployment_settings where id');
    expect(env[0]?.environment, "the Accounts journey needs the 'test' deployment environment").toBe('test');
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
    // Declutter DC4: the journey runs with the two Accounts switches On (the CI seed turns them On).
    const { rows: switches } = await client.query<{ pkg: boolean; one: boolean }>(
      'select s.package_single_approval as pkg, s.receipt_one_person as one from public.workflow_settings s where s.id',
    );
    expect(switches[0], 'package_single_approval and receipt_one_person must be On for this journey').toEqual({ pkg: true, one: true });
    // Unknown TOTP secrets from earlier runs: every journey user enrols afresh.
    await client.query('delete from auth.mfa_factors where user_id = any($1::uuid[])', [Object.values(USERS).map((u) => u.id)]);
  });
}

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

async function rpcOk<T>(client: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await client.rpc(fn, args);
  if (error) throw new Error(`${fn} failed (${error.code ?? 'no code'}: ${error.message})`);
  return data as T;
}

/**
 * SYNTHETIC FIXTURE STEP: the Sales owner confirms a synthetic hotel booking
 * through the same database commands the booking screens call, under the
 * owner's own aal2 session (TOTP through the Auth API). Only the acceptance
 * proof object is written with the local service-role key, as the server does.
 * Returns the Sales client (aal2) for the unauthorized-read checks.
 */
async function salesConfirmsBooking(dealId: string): Promise<SupabaseClient> {
  const sales = createClient(supabaseUrl!, publishableKey!, { auth: noPersist });
  const signedIn = await sales.auth.signInWithPassword({ email: USERS.sales.email, password: fixturePassword! });
  if (signedIn.error) throw new Error(`Sales sign-in failed (${signedIn.error.status ?? 'no status'})`);
  const enrolled = await sales.auth.mfa.enroll({ factorType: 'totp', friendlyName: `accounts-journey-sales-${Date.now()}` });
  if (enrolled.error) throw new Error('Sales TOTP enrolment failed');
  const verified = await sales.auth.mfa.challengeAndVerify({ factorId: enrolled.data.id, code: await totpCode(enrolled.data.totp.secret) });
  if (verified.error) throw new Error('Sales TOTP verification failed');

  const opened = await rpcOk<{ versionId: string; rowVersion: number }>(sales, 'booking_open_draft', { p_deal_id: dealId });
  await rpcOk(sales, 'booking_save_draft', {
    p_version_id: opened.versionId,
    p_expected_row_version: opened.rowVersion,
    p_facts: {
      hotelName: 'Synthetic Accounts Journey Hotel',
      city: 'Synthetic City',
      checkIn: '2026-12-10',
      checkOut: '2026-12-12',
      rooms: 1,
      roomType: null,
      mealPlan: null,
      adults: 2,
      children: 0,
      inclusions: null,
      specialRequests: null,
      purchaseBudgetPaise: '3000000',
    },
    p_selling_total_paise: '7654321',
    p_selling_total_provided: true,
  });
  const proof = Buffer.from(`%PDF-1.4\n% Synthetic acceptance for the Accounts journey ${dealId}\n%%EOF\n`);
  const ev = await rpcOk<{ evidenceId: string; objectPath: string }>(sales, 'booking_begin_evidence', {
    p_version_id: opened.versionId,
    p_kind: 'acceptance_message',
    p_file_name: 'acceptance.pdf',
    p_mime: 'application/pdf',
    p_size_bytes: proof.byteLength,
    p_sha256: createHash('sha256').update(proof).digest('hex'),
  });
  const stored = await createClient(supabaseUrl!, secretKey!, { auth: noPersist })
    .storage.from('booking-evidence')
    .upload(ev.objectPath, new Blob([proof], { type: 'application/pdf' }), { contentType: 'application/pdf', upsert: false });
  if (stored.error) throw new Error('acceptance proof upload failed');
  await rpcOk(sales, 'booking_finish_evidence', { p_evidence_id: ev.evidenceId, p_ok: true });
  const ready = await rpcOk<{ contentHash: string }>(sales, 'booking_readiness', { p_version_id: opened.versionId });
  await rpcOk(sales, 'booking_confirm', { p_version_id: opened.versionId, p_expected_content_hash: ready.contentHash });
  return sales;
}

// ---------------------------------------------------------------------------
// Screen steps
// ---------------------------------------------------------------------------

/**
 * Declutter DC4: the Accounts deal page keeps its address and shows one tab
 * at a time (Package · Receipts · Documents, `?tab=`; the old `review` opens
 * Package, `money`, `dues` and `refunds` open Receipts). "Record receipt" sits
 * at the top of every tab and opens the record form in a drawer.
 */
type AccountsDealTab = 'package' | 'receipts' | 'documents';
async function openDeal(page: Page, dealId: string, reference: string, tab: AccountsDealTab) {
  await page.goto(`/app/accounts/deals/${dealId}?tab=${tab}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(reference);
}

const packageRegion = (page: Page) => page.getByRole('region', { name: 'Package', exact: true });
const billingRegion = (page: Page) => page.getByRole('region', { name: 'Billing details', exact: true });

/** "Approve package": the trigger opens a confirmation dialog; the keyed form is inside it. */
async function approvePackage(page: Page) {
  await packageRegion(page).getByRole('button', { name: 'Approve package' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Marks the billing details as checked.');
  await dialog.getByRole('form', { name: 'Approve package' }).getByRole('button', { name: 'Yes, approve package' }).click();
  await expect(packageRegion(page)).toContainText('Approved. Purchase has the go-ahead for every hotel in it.', { timeout: 30_000 });
  await expect(billingRegion(page)).toContainText('Billing checked');
}

const doneIn = (scope: Locator) => scope.getByRole('status').filter({ hasText: 'Done:' });
const refusedIn = (scope: Locator) => scope.getByRole('alert').filter({ hasText: 'Not saved:' });

const MODE_LABEL = { bank_transfer: 'Bank transfer', upi: 'UPI', cash: 'Cash', cheque: 'Cheque' } as const;
type Mode = keyof typeof MODE_LABEL;

interface ReceiptInput {
  mode: Mode;
  amount: string;
  payerName: string;
  pan: string;
  reference?: string;
  collector?: string;
  cheque?: { number: string; micr: string; date: string };
  /** Bank transfer, UPI and cheque: the proof chosen in the same form (a small synthetic PDF, unique per receipt). Cash gives a reference. */
  proof?: { name: string; text: string };
}

/** DC4: the "Record receipt" drawer (a modal dialog), opened from the top of the deal page when it is not open yet. */
async function receiptForm(page: Page): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: 'Record receipt' });
  if (!(await dialog.isVisible())) {
    await page.getByRole('button', { name: 'Record receipt', exact: true }).click();
    await expect(dialog).toBeVisible();
  }
  return dialog.getByRole('form', { name: 'Record receipt' });
}

/** Closes an open drawer (Escape), so the page behind it can be read again. */
async function closeDrawer(page: Page) {
  if ((await page.getByRole('dialog').count()) === 0) return;
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

const syntheticPdf = (text: string) => Buffer.from(`%PDF-1.4\n% ${text}. Synthetic, not a real payment.\n%%EOF\n`);

/** Fills the "Record receipt" form in its drawer, proof file included (does not submit). */
async function fillReceipt(page: Page, input: ReceiptInput): Promise<Locator> {
  const form = await receiptForm(page);
  await form.getByRole('radio', { name: new RegExp(`^${MODE_LABEL[input.mode]}\\b`) }).check();
  await form.getByLabel('Amount received (₹)').fill(input.amount);
  await form.getByLabel('Date received').fill(istToday());
  await form.getByLabel('Collecting branch').selectOption({ label: BRANCH_NAME });
  if (input.mode === 'cash') await form.getByLabel('Who collected the cash').selectOption({ label: input.collector ?? USERS.a.name });
  await form.getByLabel('Payer name').fill(input.payerName);
  await form.getByLabel('Payer PAN').fill(input.pan);
  if (input.mode === 'bank_transfer' || input.mode === 'upi') {
    // Choose this run's approved account explicitly (never rely on a preselected single option).
    const select = form.getByLabel('Company account the money was paid into');
    const label = DEST[input.mode === 'upi' ? 'upi' : 'bank'].label;
    const value = await select.locator('option').filter({ hasText: label }).getAttribute('value');
    await select.selectOption(value!);
  }
  if (input.mode === 'bank_transfer') await form.getByLabel('Bank reference (UTR)').fill(input.reference!);
  if (input.mode === 'upi') await form.getByLabel('UPI transaction reference').fill(input.reference!);
  // Owner decision 4 Dec 2026 (R1-02): cash recorded and checked in one step needs proof, a file or a payment
  // reference; this journey gives the reference.
  if (input.mode === 'cash') {
    const proof = form.getByRole('group', { name: 'Proof of payment' });
    await proof.getByLabel('Payment reference', { exact: true }).fill(input.reference!);
  }
  if (input.mode === 'cheque') {
    await form.getByLabel('Cheque number').fill(input.cheque!.number);
    await form.getByLabel('MICR code').fill(input.cheque!.micr);
    await form.getByLabel('Cheque date').fill(input.cheque!.date);
    // DC4: no "Account payee" tick any more.
    await expect(form.getByRole('checkbox', { name: /Account payee/ })).toHaveCount(0);
  }
  if (input.mode !== 'cash') {
    await form.getByLabel(input.mode === 'cheque' ? 'Cheque image' : 'Payment proof', { exact: true }).setInputFiles({
      name: input.proof!.name,
      mimeType: 'application/pdf',
      buffer: syntheticPdf(input.proof!.text),
    });
  }
  return form;
}

const RECEIPT_NO = /[Rr]eceipt (R-\d{4}-\d{2}-\d{6,})/;

/** Records (and, in the same step, checks) a receipt through the screen; returns its internal receipt number. */
async function recordReceipt(page: Page, input: ReceiptInput): Promise<string> {
  const form = await fillReceipt(page, input);
  await form.getByRole('button', { name: 'Record receipt', exact: true }).click();
  const done = doneIn(form);
  await expect(done).toContainText(
    input.mode === 'cheque' ? 'recorded and checked. It counts as money when the bank clears the cheque.' : 'recorded and checked. It counts as customer money.',
    { timeout: 30_000 },
  );
  const receiptNo = RECEIPT_NO.exec((await done.textContent()) ?? '')?.[1];
  expect(receiptNo, 'receipt number in the confirmation').toBeTruthy();
  await closeDrawer(page);
  return receiptNo!;
}

/**
 * One receipt is one row group of the "Customer receipts" table: the row
 * (status and the one row button) and its folded Details (facts, proof files
 * and the other actions).
 */
function receiptCard(page: Page, receiptNo: string): Locator {
  return page.getByRole('table', { name: /Customer receipts/ }).locator('tbody')
    .filter({ has: page.locator('td[data-label="Receipt"]', { hasText: new RegExp(`^${esc(receiptNo)} ·`) }) });
}

/** The receipt's row group with its Details fold open (proof files and the other actions are inside it). */
async function receiptDetails(page: Page, receiptNo: string): Promise<Locator> {
  const card = receiptCard(page, receiptNo);
  const fold = card.locator('details[data-slot="fold"]').first();
  if (!(await fold.evaluate((d) => (d as HTMLDetailsElement).open))) await fold.locator(':scope > summary').click();
  await expect(fold).toHaveAttribute('open', '');
  return card;
}

// Company accounts (synthetic labels without digits: labels may not carry account numbers).
// Labels are unique per run (letters only), so a re-run or another suite's
// leftovers on the same stack can never be confused with this run's accounts.
const RUN_LETTERS = String(Date.now()).slice(-6).replace(/[0-9]/g, (d) => 'ABCDEFGHIJ'[Number(d)]!);
const DEST = {
  bank: { label: `Synthetic journey bank ${RUN_LETTERS}`, account: '000123456789', masked: 'XXXX6789' },
  upi: { label: `Synthetic journey UPI ${RUN_LETTERS}`, upiId: 'synthetic.journey@synbank', masked: 's***@synbank' },
} as const;

/**
 * SYNTHETIC FIXTURE STEP: the company accounts page is closed (declutter DC0),
 * so A submits the two accounts and B approves them through the same database
 * commands under their own aal2 browser sessions. The database keeps its
 * second-person rule for company accounts.
 */
async function seedDestinations(ctxA: BrowserContext, ctxB: BrowserContext) {
  const tokenA = await accessTokenOf(ctxA);
  const tokenB = await accessTokenOf(ctxB);
  for (const kind of ['bank', 'upi'] as const) {
    const fields = kind === 'bank'
      ? { kind: 'bank', label: DEST.bank.label, holderName: 'Synthetic Holidays Journey', bankName: 'Synthetic Bank', accountNumber: DEST.bank.account, ifsc: 'SYNB0001234' }
      : { kind: 'upi', label: DEST.upi.label, payeeName: 'Synthetic Holidays Journey', upiId: DEST.upi.upiId };
    const submitted = await rpcAs(supabaseUrl!, publishableKey!, tokenA, 'company_destination_submit', {
      p_entity_id: ENTITY_ID,
      p_destination_id: null,
      p_fields: fields,
      p_expected_row_version: null,
      p_request_id: crypto.randomUUID(),
    });
    expect(submitted.status, `submit ${kind}: ${JSON.stringify(submitted.body)}`).toBeLessThan(300);
    const version = submitted.body as { versionId: string; rowVersion: number };
    const own = await rpcAs(supabaseUrl!, publishableKey!, tokenA, 'company_destination_approve', {
      p_version_id: version.versionId,
      p_expected_row_version: version.rowVersion,
      p_request_id: crypto.randomUUID(),
    });
    expect(own.body.message, 'the submitter cannot approve a company account').toBe('not_self_approval');
    const approved = await rpcAs(supabaseUrl!, publishableKey!, tokenB, 'company_destination_approve', {
      p_version_id: version.versionId,
      p_expected_row_version: version.rowVersion,
      p_request_id: crypto.randomUUID(),
    });
    expect(approved.status, `approve ${kind}: ${JSON.stringify(approved.body)}`).toBeLessThan(300);
  }
}

async function openSummary(scope: Locator, text: string) {
  await scope.locator('summary').filter({ hasText: text }).first().click();
}

const PROOF_LABEL = { bank_proof: 'Bank proof (statement line or credit advice)', cheque_image: 'Cheque image' } as const;

/** Uploads a small synthetic PDF as more proof for a receipt (real private Storage through the server). */
async function uploadProof(page: Page, receiptNo: string, kind: keyof typeof PROOF_LABEL, fileName: string, stamp: number) {
  const card = await receiptDetails(page, receiptNo);
  await openSummary(card, 'Upload proof');
  const form = page.getByRole('form', { name: `Upload proof for ${receiptNo}` });
  await form.getByLabel('What is this file?').selectOption({ label: PROOF_LABEL[kind] });
  await form.getByLabel('File', { exact: true }).setInputFiles({
    name: fileName,
    mimeType: 'application/pdf',
    buffer: syntheticPdf(`Synthetic ${kind} for ${receiptNo}, run ${stamp}`),
  });
  await form.getByRole('button', { name: 'Upload file' }).click();
  // The proof list sits in the row's Details fold; it is read by its label so a re-rendered fold cannot hide it.
  await expect(receiptCard(page, receiptNo).locator(`ul[aria-label="Proof files of ${receiptNo}"]`)).toContainText(fileName, { timeout: 30_000 });
}

async function receiptRow(receiptNo: string) {
  return db(async (client) => {
    const { rows } = await client.query<{ id: string; status: string; recorded_by: string; verified_by: string | null }>(
      'select id, status, recorded_by, verified_by from public.customer_receipts where legal_entity_id = $1 and receipt_no = $2',
      [ENTITY_ID, receiptNo],
    );
    expect(rows).toHaveLength(1);
    return rows[0]!;
  });
}

async function signInAndEnrol(context: BrowserContext, email: string): Promise<Page> {
  const page = await context.newPage();
  await signInViaUi(page, email, fixturePassword!);
  await enrolTotpViaUi(page);
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Welcome');
  return page;
}

async function expectNotFound(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
  await expect(page, path).not.toHaveURL(/\/sign-in/);
}

// ---------------------------------------------------------------------------

test.describe('real Accounts browser journey (Phase 5B Milestone A section 8, declutter DC4)', () => {
  test.skip(!configured, 'Real local Supabase stack not configured (LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, Supabase URL and keys).');
  test.describe.configure({ mode: 'serial' });

  test('one Accounts person: package approval, receipts checked with proof, cheques, caps and retries', async ({ browser }, testInfo) => {
    test.setTimeout(900_000);
    mkdirSync(shotDir, { recursive: true });
    const stamp = Date.now();
    const tag = String(stamp).slice(-8);
    const csp = cspRecorder();
    const fixtureFile = join(testInfo.project.testDir, '..', '..', 'supabase', 'fixtures', 'journeys', 'accounts_journey.sql');

    const deal1 = { ref: `SYN-FIN-${tag}-1`, title: 'Synthetic Accounts journey deal (package)' };
    const deal2 = { ref: `SYN-FIN-${tag}-2`, title: 'Synthetic Accounts journey deal (receipts)' };
    const deal3 = { ref: `SYN-FIN-${tag}-3`, title: 'Synthetic Accounts journey deal (cash cap)' };

    const { ids, salesClient } = await test.step('fixture: synthetic finance entity, Accounts people, deals and a submitted package', async () => {
      await loadAccountsFixture(fixtureFile);
      const ids = { d1: await newDeal(deal1.ref, deal1.title), d2: await newDeal(deal2.ref, deal2.title), d3: await newDeal(deal3.ref, deal3.title) };
      const salesClient = await salesConfirmsBooking(ids.d1);
      return { ids, salesClient };
    });

    const ctxA = await csp.track(browser, 'accounts-a');
    const ctxB = await csp.track(browser, 'accounts-b');
    const { a, b } = await test.step('both Accounts people sign in and enrol TOTP through the UI (aal2)', async () => {
      const a = await signInAndEnrol(ctxA, USERS.a.email);
      const b = await signInAndEnrol(ctxB, USERS.b.email);
      await expectHardenedAuthCookies(ctxA, false);
      await expectHardenedAuthCookies(ctxB, false);
      return { a, b };
    });

    await test.step('company accounts (closed page): A submits a bank account and a UPI ID, B approves them', async () => {
      await seedDestinations(ctxA, ctxB);
      const rows = await db(async (client) => (await client.query<{ maker: string; decided_by: string }>(
        `select v.maker, v.decided_by from public.company_destination_versions v
         join public.company_destinations d on d.id = v.destination_id
         where d.legal_entity_id = $1 and v.status = 'approved' and d.label = any($2::text[])`,
        [ENTITY_ID, [DEST.bank.label, DEST.upi.label]],
      )).rows);
      expect(rows).toEqual([{ maker: USERS.a.id, decided_by: USERS.b.id }, { maker: USERS.a.id, decided_by: USERS.b.id }]);
    });

    await test.step('cash custody and company account pages cannot be opened', async () => {
      for (const page of [a, b]) {
        await expectNotFound(page, '/app/accounts/cash');
        await expectNotFound(page, '/app/accounts/destinations');
      }
    });

    await test.step('Packages to approve lists the submitted package; exact lookup finds a deal with nothing yet', async () => {
      await a.goto('/app/accounts');
      await expect(a.getByRole('heading', { level: 1, name: 'Packages to approve' })).toBeVisible();
      const row = a.getByRole('row').filter({ hasText: deal1.ref });
      await expect(row).toContainText('Waiting for approval');
      await expect(row).toContainText('Add the billing details, then approve');
      await expect(row.getByRole('link', { name: `Open package ${deal1.ref}` })).toHaveAttribute('href', `/app/accounts/deals/${ids.d1}?tab=package`);
      await expect(a.getByRole('row').filter({ hasText: deal2.ref })).toHaveCount(0);
      const main = a.getByRole('main');
      await main.getByRole('searchbox', { name: 'Find a deal by its exact reference' }).fill(deal2.ref);
      await main.getByRole('button', { name: 'Search', exact: true }).click();
      const lookup = main.locator('[data-slot="accounts-lookup"]');
      await expect(lookup).toContainText(`${deal2.ref} · ${deal2.title}`);
      await expect(lookup.getByRole('link', { name: `Open ${deal2.ref}` })).toHaveAttribute('href', `/app/accounts/deals/${ids.d2}`);
      await shot(a, 'queue-and-lookup');
    });

    await test.step('the package cannot be approved without billing details; A returns it (a short reason is refused and kept)', async () => {
      await openDeal(a, ids.d1, deal1.ref, 'package');
      await expect(billingRegion(a)).toContainText('Billing not entered yet');
      const approve = packageRegion(a).getByRole('button', { name: 'Approve package' });
      await expect(approve).toHaveAttribute('aria-disabled', 'true');
      await expect(packageRegion(a)).toContainText('This Deal has no billing details yet.');
      await openSummary(packageRegion(a), 'Return package');
      const form = a.getByRole('form', { name: 'Return package' });
      await form.getByLabel('Reason').fill('Too short');
      await form.getByRole('button', { name: 'Return package' }).click();
      await expect(refusedIn(form)).toBeVisible({ timeout: 30_000 });
      await expect(form.getByLabel('Reason')).toHaveValue('Too short');
      await expect(form.getByLabel('Reason')).toHaveAttribute('aria-invalid', 'true');
      await form.getByLabel('Reason').fill('Synthetic journey: check-in date differs from the voucher');
      await form.getByRole('button', { name: 'Return package' }).click();
      await expect(packageRegion(a)).toContainText('Returned to Sales', { timeout: 30_000 });
      await expect(packageRegion(a)).toContainText('Synthetic journey: check-in date differs from the voucher');
      await shot(a, 'package-returned');
    });

    await test.step('A enters the billing details and approves the package alone: billing checked by the approval', async () => {
      const form = a.getByRole('form', { name: 'Customer billing details' });
      await form.getByLabel('Billing name').fill('Synthetic Customer Billing Name');
      await form.getByLabel('Address line 1').fill('1 Synthetic Street');
      await form.getByLabel('City').fill('Jodhpur');
      await form.getByLabel('State code').fill('08');
      await form.getByLabel('PIN code').fill('342001');
      await form.getByRole('button', { name: 'Save billing details' }).click();
      // The action revalidates the page and the form re-mounts, so the page state is asserted, not "Done:".
      await expect(billingRegion(a)).toContainText('Billing not checked yet', { timeout: 30_000 });
      // DC4: no separate billing check.
      await expect(a.getByRole('button', { name: 'Check billing details' })).toHaveCount(0);
      await approvePackage(a);
      const state = await db(async (client) => (await client.query<{ billing: string; checker: string; reviewer: string; by_approval: string }>(
        `select b.status as billing, b.verified_by as checker, r.reviewed_by as reviewer,
           (select a.details ->> 'byPackageApproval' from public.audit_events a
             where a.action = 'finance.billing_verified' and a.target_id = $1 order by a.occurred_at desc limit 1) as by_approval
         from public.customer_billing_profiles b
         join public.accounts_booking_reviews r on r.deal_id = b.deal_id
         where b.deal_id = $1 and r.status = 'approved'`,
        [ids.d1],
      )).rows);
      expect(state).toEqual([{ billing: 'verified', checker: USERS.a.id, reviewer: USERS.a.id, by_approval: 'true' }]);
      await shot(a, 'package-approved');
    });

    await test.step('billing correction after approval: the package waits again; A approves it again', async () => {
      await openSummary(billingRegion(a), 'Edit billing details');
      const form = a.getByRole('form', { name: 'Customer billing details' });
      await form.getByLabel('Address line 1').fill('2 Synthetic Street (corrected)');
      await form.getByRole('button', { name: 'Save billing details' }).click();
      await expect(billingRegion(a)).toContainText('Billing not checked yet', { timeout: 30_000 });
      await expect(billingRegion(a)).toContainText('2 Synthetic Street (corrected)');
      await expect(packageRegion(a)).toContainText('Waiting again since the last decision.');
      await approvePackage(a);
      await shot(a, 'billing-corrected-and-approved');
    });

    await test.step("the Deal's Sales person is refused every Accounts read and command", async () => {
      const salesQueue = await salesClient.rpc('accounts_queue', { p_filter: 'all' });
      expect(salesQueue.error?.message).toBe('not_authorized');
      const salesDetail = await salesClient.rpc('accounts_deal_detail', { p_deal_id: ids.d1 });
      expect(salesDetail.error ? salesDetail.error.message : salesDetail.data).toEqual(salesDetail.error ? 'not_authorized' : null);
      const versionId = await db(async (client) => (await client.query<{ id: string }>(
        'select v.id from public.booking_versions v where v.deal_id = $1 order by v.version_no desc limit 1', [ids.d1],
      )).rows[0]!.id);
      const approve = await salesClient.rpc('accounts_review_approve', { p_booking_version_id: versionId, p_expected_row_version: 1, p_request_id: crypto.randomUUID() });
      expect(approve.error?.message).toBe('not_authorized');
      const record = await salesClient.rpc('dc_receipt_record_checked', {
        p_deal_id: ids.d1,
        p_fields: { mode: 'cash', amountPaise: '100000' },
        p_request_id: crypto.randomUUID(),
      });
      expect(record.error?.message).toBe('not_authorized');
    });

    const bankNo = await test.step('A records a bank transfer with its proof: recorded and checked in one step', async () => {
      await openDeal(a, ids.d1, deal1.ref, 'receipts');
      const no = await recordReceipt(a, {
        mode: 'bank_transfer',
        amount: '10000',
        payerName: 'Synthetic Bank Payer',
        pan: 'SYNBA0001A',
        reference: `SYNUTR${tag}`,
        proof: { name: `bank-proof-${tag}.pdf`, text: `Synthetic bank_proof for the bank transfer, run ${stamp}` },
      });
      const card = receiptCard(a, no);
      await expect(card).toContainText('Received');
      await expect(card).toContainText(`Checked by ${USERS.a.name}`);
      await expect(card).toContainText('1 file');
      await expect(card.locator(`ul[aria-label="Proof files of ${no}"]`)).toContainText(`bank-proof-${tag}.pdf`);
      // Declutter (fixes-accounts.md, "Receipts table"): the details fold still names the company account the
      // money was paid into; the company account version and the "as approved" note are gone with that page.
      const paidInto = (await receiptDetails(a, no)).locator('dt', { hasText: /^Paid into$/ }).locator('xpath=following-sibling::dd[1]');
      await expect(paidInto).toHaveText(`${DEST.bank.label} · Bank account · Synthetic Bank ${DEST.bank.masked}`);
      await expect(card).not.toContainText(/version \d|As approved when this receipt was recorded/);
      await expect(card.getByRole('button', { name: /Verify receipt/ })).toHaveCount(0);
      await expect(a.getByRole('region', { name: 'Money for this deal' })).toContainText('₹10,000.00');
      const row = await receiptRow(no);
      expect(row).toMatchObject({ status: 'verified', recorded_by: USERS.a.id, verified_by: USERS.a.id });
      const audit = await db(async (client) => (await client.query<{ one: string }>(
        `select details ->> 'onePerson' as one from public.audit_events where action = 'finance.receipt_verified' and target_id = $1`, [row.id],
      )).rows);
      expect(audit).toEqual([{ one: 'true' }]);
      await shot(a, 'bank-transfer-received');
      return no;
    });

    await test.step('proof is in private Storage: a short-lived signed download for Accounts, nothing public, nothing for Sales', async () => {
      const link = (await receiptDetails(a, bankNo)).getByRole('link', { name: `bank-proof-${tag}.pdf` });
      const href = (await link.getAttribute('href')) ?? '';
      expect(href).toMatch(/^\/app\/accounts\/files\/[0-9a-f-]{36}$/);
      const redirect = await a.request.get(href, { maxRedirects: 0 });
      expect(redirect.status()).toBe(302);
      const location = redirect.headers()['location'] ?? '';
      expect(new URL(location).origin).toBe(new URL(supabaseUrl!).origin);
      expect(isLoopbackUrl(location), 'the app under test uses the loopback stack').toBe(true);
      const file = await fetch(location);
      expect(file.status).toBe(200);
      expect(await file.text()).toContain(`Synthetic bank_proof for the bank transfer, run ${stamp}`);

      const objectPath = await db(async (client) => {
        const { rows } = await client.query<{ object_path: string }>(
          `select e.object_path from public.finance_evidence e join public.customer_receipts r on r.id = e.receipt_id
           where r.legal_entity_id = $1 and r.receipt_no = $2 and e.status = 'stored'`,
          [ENTITY_ID, bankNo],
        );
        return rows[0]!.object_path;
      });
      const publicRead = await fetch(`${supabaseUrl}/storage/v1/object/public/finance-evidence/${objectPath}`);
      expect(publicRead.status, 'the bucket is private').not.toBe(200);
      const { data: salesSession } = await salesClient.auth.getSession();
      const salesRead = await fetch(`${supabaseUrl}/storage/v1/object/authenticated/finance-evidence/${objectPath}`, {
        headers: { apikey: publishableKey!, Authorization: `Bearer ${salesSession.session!.access_token}` },
      });
      expect(salesRead.status, 'Sales cannot read finance proof').not.toBe(200);
      const evidenceId = href.split('/').pop()!;
      const salesAttempt = await salesClient.rpc('finance_evidence_authorize_download', { p_evidence_id: evidenceId });
      expect(salesAttempt.error?.message).toBe('not_authorized');
      // Sales with a full aal2 session in a browser: the route answers the same readable 404 as a missing file.
      const salesCtx = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
      await salesCtx.addCookies(await authCookies(ctxB));
      await writeSessionCookie(salesCtx, salesSession.session as unknown as StoredSession);
      const salesRes = await salesCtx.request.get(href, { maxRedirects: 0 });
      expect(salesRes.status()).toBe(404);
      expect(await salesRes.text()).toContain('This file does not exist or you cannot open it.');
      await salesCtx.close();
      // A file id that is not visible looks exactly like a missing one: a plain 404.
      const missing = await a.request.get('/app/accounts/files/00000000-0000-4000-8000-000000000000', { maxRedirects: 0 });
      expect(missing.status()).toBe(404);
    });

    await test.step("cheque: A records it with the image (waiting for the bank), adds the bank proof and records it cleared", async () => {
      await openDeal(a, ids.d2, deal2.ref, 'receipts');
      const no = await recordReceipt(a, {
        mode: 'cheque',
        amount: '15000',
        payerName: 'Synthetic Cheque Payer',
        pan: 'SYNCH0001Q',
        cheque: { number: tag.slice(-6), micr: '110002001', date: istToday() },
        proof: { name: `cheque-image-${tag}.pdf`, text: `Synthetic cheque_image for the cheque, run ${stamp}` },
      });
      await expect(receiptCard(a, no)).toContainText('Cheque waiting for the bank');
      expect(await receiptRow(no)).toMatchObject({ status: 'pending_clearance', recorded_by: USERS.a.id, verified_by: USERS.a.id });
      await uploadProof(a, no, 'bank_proof', `cheque-credit-${tag}.pdf`, stamp);
      await openSummary(await receiptDetails(a, no), 'Record cheque cleared');
      const clear = a.getByRole('form', { name: `Record cheque cleared ${no}` });
      await clear.getByLabel('Date the bank cleared it').fill(istToday());
      await clear.getByRole('button', { name: 'Record cheque cleared' }).click();
      await expect(receiptCard(a, no).locator('td[data-label="Status"]')).toContainText('Received', { timeout: 30_000 });
      expect((await receiptRow(no)).status).toBe('cleared');
      await shot(a, 'cheque-cleared');
    });

    await test.step('two browsers record cash for one payer at the same moment: the cap admits exactly one', async () => {
      const pan = runPan(tag, 10);
      await openDeal(a, ids.d3, deal3.ref, 'receipts');
      await openDeal(b, ids.d3, deal3.ref, 'receipts');
      const amount = String(Math.floor(CASH_CAP_RUPEES * 0.6));
      const formA = await fillReceipt(a, { mode: 'cash', amount, payerName: 'Synthetic Capped Payer', pan, collector: USERS.a.name, reference: `SYNCASHA${tag}` });
      const formB = await fillReceipt(b, { mode: 'cash', amount, payerName: 'Synthetic Capped Payer', pan, collector: USERS.b.name, reference: `SYNCASHB${tag}` });
      await Promise.all([
        formA.getByRole('button', { name: 'Record receipt', exact: true }).click(),
        formB.getByRole('button', { name: 'Record receipt', exact: true }).click(),
      ]);
      const outcome = async (form: Locator) => {
        await expect(doneIn(form).or(refusedIn(form))).toBeVisible({ timeout: 30_000 });
        return (await doneIn(form).count()) > 0 ? 'done' : ((await refusedIn(form).textContent()) ?? '');
      };
      const results = [await outcome(formA), await outcome(formB)];
      expect(results.filter((r) => r === 'done')).toHaveLength(1);
      expect(results.find((r) => r !== 'done')).toMatch(/over the company cash limit/);
      const total = await db(async (client) => {
        const { rows } = await client.query<{ n: number; s: string; checked: number }>(
          `select count(*)::int as n, coalesce(sum(amount_paise), 0)::text as s,
             count(*) filter (where status = 'verified' and verified_by = recorded_by)::int as checked
           from public.customer_receipts where deal_id = $1 and mode = 'cash' and payer_pan = $2`,
          [ids.d3, pan],
        );
        return rows[0]!;
      });
      expect(total.n).toBe(1);
      expect(total.checked, 'the admitted cash receipt is checked by the person who recorded it').toBe(1);
      // The admitted receipt keeps the reference typed in its own form (R1-02); the refused one left nothing.
      const refs = await db(async (client) => (await client.query<{ reference: string }>(
        `select x.reference from public.customer_receipt_cash_references x
           join public.customer_receipts r on r.id = x.receipt_id
          where r.deal_id = $1 and r.mode = 'cash' and r.payer_pan = $2`,
        [ids.d3, pan],
      )).rows.map((r) => r.reference));
      expect(refs).toEqual([results[0] === 'done' ? `SYNCASHA${tag}` : `SYNCASHB${tag}`]);
      expect(BigInt(total.s) <= BigInt(CASH_CAP_RUPEES) * 100n).toBe(true);
      await shot(a, 'cash-cap-a');
      await shot(b, 'cash-cap-b');
    });

    await test.step('exact retry of a submitted request replays it; a changed retry with the same request id is refused', async () => {
      await openDeal(a, ids.d2, deal2.ref, 'receipts');
      const input: ReceiptInput = {
        mode: 'bank_transfer',
        amount: '1234',
        payerName: 'Synthetic Retry Payer',
        pan: 'SYNRT0001R',
        reference: `SYNRETRY${tag}`,
        proof: { name: `retry-proof-${tag}.pdf`, text: `Synthetic bank_proof for the retry, run ${stamp}` },
      };
      let form = await fillReceipt(a, input);
      const requestId = await form.locator('input[name="requestId"]').inputValue();
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
      await form.getByRole('button', { name: 'Record receipt', exact: true }).click();
      await expect(doneIn(form)).toContainText('recorded and checked', { timeout: 30_000 });
      const first = RECEIPT_NO.exec((await doneIn(form).textContent()) ?? '')?.[1];
      expect(first).toBeTruthy();

      // The same submission again (for example after a lost response): the page is given the
      // original request id, exactly as an unconfirmed retry keeps it, and the same file.
      form = await fillReceipt(a, input);
      await form.locator('input[name="requestId"]').evaluate((el, id) => ((el as HTMLInputElement).value = id), requestId);
      await form.getByRole('button', { name: 'Record receipt', exact: true }).click();
      await expect(doneIn(form)).toContainText(`Receipt ${first} recorded and checked`, { timeout: 30_000 });
      await expect(doneIn(form)).toContainText('(already recorded; nothing changed)');

      form = await fillReceipt(a, { ...input, amount: '1235' });
      await form.locator('input[name="requestId"]').evaluate((el, id) => ((el as HTMLInputElement).value = id), requestId);
      await form.getByRole('button', { name: 'Record receipt', exact: true }).click();
      await expect(refusedIn(form)).toContainText('This form was already submitted with different details.', { timeout: 30_000 });
      // A refusal keeps what was typed.
      await expect(form.getByLabel('Amount received (₹)')).toHaveValue('1235');

      // The receipt itself carries the record step's derived request id (authz.dc_request).
      const rows = await db(async (client) =>
        (await client.query<{ receipt_no: string; amount_paise: string; status: string }>(
          `select receipt_no, amount_paise::text, status from public.customer_receipts
           where legal_entity_id = $1 and request_id = authz.dc_request('record', $2::uuid)`,
          [ENTITY_ID, requestId],
        )).rows,
      );
      expect(rows).toEqual([{ receipt_no: first, amount_paise: '123400', status: 'verified' }]);
      await shot(a, 'retry-replayed-and-conflict-refused');
    });

    await test.step('legacy cash without proof (review 3 R3-08): no Verify; rejected as a data error, then corrected with a reference and checked', async () => {
      // SYNTHETIC FIXTURE STEP: a cash receipt recorded before the one-person switch was On has no proof. The fixture
      // Super Admin turns receipt_one_person Off through the audited setter for this one record step (Accounts A,
      // the old record step through the Data API) and On again at once; the rest happens on screen.
      const setOnePerson = (on: boolean) => db(async (client) => {
        await client.query('begin');
        try {
          const now = Math.floor(Date.now() / 1000);
          const claims = { sub: SEED_SUPER_ADMIN, role: 'authenticated', aal: 'aal2', aud: 'authenticated', iat: now, exp: now + 900,
            amr: [{ method: 'password', timestamp: now - 30 }, { method: 'totp', timestamp: now - 30 }] };
          await client.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
          await client.query('set local role authenticated');
          await client.query('select public.admin_set_workflow_setting($1, $2, $3)', ['receipt_one_person', on,
            `Synthetic: Accounts journey legacy cash receipt, run ${stamp}`]);
          await client.query('commit');
        } catch (error) {
          await client.query('rollback').catch(() => undefined);
          throw error;
        }
      });
      const pan = runPan(tag, 11);
      let legacyNo = '';
      await setOnePerson(false);
      try {
        const recorded = await rpcAs(supabaseUrl!, publishableKey!, await accessTokenOf(ctxA), 'receipt_record', {
          p_deal_id: ids.d2,
          p_fields: { mode: 'cash', amountPaise: '50000', receivedOn: istToday(), branchId: SYN_BRANCH_ID, collectorUserId: USERS.a.id,
            payerName: 'Synthetic Legacy Cash Payer', payerPan: pan },
          p_request_id: crypto.randomUUID(),
        });
        expect(recorded.status, `legacy cash record: ${JSON.stringify(recorded.body)}`).toBeLessThan(300);
        legacyNo = String((recorded.body as { receiptNo?: string }).receiptNo);
      } finally {
        await setOnePerson(true);
      }
      const legacy = await receiptRow(legacyNo);
      expect(legacy).toMatchObject({ status: 'recorded', recorded_by: USERS.a.id, verified_by: null });

      await openDeal(a, ids.d2, deal2.ref, 'receipts');
      const card = await receiptDetails(a, legacyNo);
      // R3-02: Verify is unavailable and says what to do instead; no proof can be added to a recorded cash receipt.
      const verify = card.getByRole('button', { name: `Verify receipt ${legacyNo}` });
      await expect(verify).toHaveAttribute('aria-disabled', 'true');
      await expect(verify).toHaveAccessibleDescription(/This cash receipt has no proof, so it cannot be checked\. Reject it as “Details entered wrongly”, then use “Record a correction” with proof\./);

      await openSummary(card, 'Reject receipt');
      const reject = a.getByRole('form', { name: `Reject receipt ${legacyNo}` });
      await reject.getByLabel('What happened').selectOption({ label: 'Details entered wrongly' });
      await reject.getByLabel('Reason').fill('Synthetic: recorded without proof before the switch, record again with proof');
      await reject.getByRole('button', { name: 'Reject receipt' }).click();
      await expect.poll(async () => (await receiptRow(legacyNo)).status, { timeout: 30_000 }).toBe('rejected');

      // Record a correction: cash, so the form asks for proof and records and checks it in one step (R3-06).
      await openDeal(a, ids.d2, deal2.ref, 'receipts');
      const rejectedCard = await receiptDetails(a, legacyNo);
      await openSummary(rejectedCard, 'Record a correction');
      const correct = a.getByRole('form', { name: `Record a correction of ${legacyNo}` });
      await correct.getByLabel('Amount received (₹)').fill('500');
      await correct.getByLabel('Date received').fill(istToday());
      await correct.getByLabel('Collecting branch').selectOption({ label: BRANCH_NAME });
      await correct.getByLabel('Who collected the cash').selectOption({ label: USERS.a.name });
      await correct.getByLabel('Payer name').fill('Synthetic Legacy Cash Payer');
      await correct.getByLabel('Payer PAN').fill(pan);
      await correct.getByRole('group', { name: 'Proof of payment' }).getByLabel('Payment reference', { exact: true }).fill(`SYNFIX${tag}`);
      await correct.getByRole('button', { name: 'Record correction' }).click();
      // On success the correction form unmounts (a rejected receipt that has a correction offers no other), so its
      // "Done:" status goes with it. The lasting evidence is the correction row in the database and on screen.
      type CorrectionRow = { receipt_no: string; status: string; corrects: string | null; recorded_by: string; verified_by: string | null; reference: string | null };
      const correctionRows = () => db(async (client) => (await client.query<CorrectionRow>(
        `select r.receipt_no, r.status, r.corrects_receipt_id as corrects, r.recorded_by, r.verified_by, x.reference
           from public.customer_receipts r left join public.customer_receipt_cash_references x on x.receipt_id = r.id
          where r.legal_entity_id = $1 and r.corrects_receipt_id = $2`, [ENTITY_ID, legacy.id],
      )).rows);
      await expect.poll(async () => (await correctionRows()).length, { timeout: 30_000 }).toBe(1);
      const [correction] = await correctionRows();
      if (!correction) throw new Error('the legacy cash correction row is missing');
      expect(correction).toEqual({ receipt_no: expect.stringMatching(/^R-\d{4}-\d{2}-\d{6,}$/), status: 'verified', corrects: legacy.id,
        recorded_by: USERS.a.id, verified_by: USERS.a.id, reference: `SYNFIX${tag}` });
      const correctionNo = correction.receipt_no;
      expect(correctionNo).not.toBe(legacyNo);

      // On screen: the correction is a cash receipt, Received and checked by A; the rejected one names it.
      await openDeal(a, ids.d2, deal2.ref, 'receipts');
      const correctionCard = receiptCard(a, correctionNo);
      await expect(correctionCard.locator('td[data-label="Receipt"]')).toContainText(`${correctionNo} · Cash`);
      await expect(correctionCard.locator('td[data-label="Status"]')).toContainText('Received');
      await expect(correctionCard.locator('td[data-label="Status"]')).toContainText(`Checked by ${USERS.a.name}`);
      await expect(correctionCard.getByRole('button', { name: `Verify receipt ${correctionNo}` })).toHaveCount(0);
      await expect(correct).toHaveCount(0);
      // The proof column: the correction is proved by its payment reference (no files), the legacy receipt has no
      // proof at all, and the reference itself is never shown.
      await expect(correctionCard.locator('td[data-label="Proof"]')).toHaveText('Payment reference given');
      await expect(receiptCard(a, legacyNo).locator('td[data-label="Proof"]')).toHaveText('No proof');
      await expect(a.locator('body')).not.toContainText(`SYNFIX${tag}`);
      const legacyFacts = await receiptDetails(a, legacyNo);
      await expect(legacyFacts.locator('dt', { hasText: /^Corrected by$/ }).locator('xpath=following-sibling::dd[1]')).toHaveText(correctionNo);
      await shot(a, 'legacy-cash-corrected-with-reference');
    });

    await test.step('no Content Security Policy violation in the Accounts journey', async () => {
      expect(csp.violations).toEqual([]);
    });

    await salesClient.auth.signOut({ scope: 'local' });
    await Promise.all([ctxA.close(), ctxB.close()]);
  });
});
