import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { enrolTotpViaUi, istToday, signInViaUi, sleep, withDb } from '../helpers/browser-journey';
import { isLoopbackDatabaseUrl, isLoopbackUrl, nextServerTestEnv } from '../helpers/test-env.mjs';

/**
 * Phone search, test T-E-10 (phone-search-contract.md sections 6 and 13;
 * independent review P2-2): the whole path from the find box and the Leads
 * list box through the REAL server actions, the REAL database
 * (public.crm_search_phone, row policies, the count log, the switch), the
 * REAL intake config read and the REAL Bitrix client, to a FAKE Bitrix on
 * loopback and back.
 *
 * Why this file starts its own app: the Lead look-up reads
 * BITRIX_WEBHOOK_BASE_URL from the server environment. Only the app this
 * file starts (production build, `next start`, 127.0.0.1:3102) gets it,
 * pointed at the fake below, so no other real journey (served on 3100 by
 * playwright.real.config.ts) ever has a Bitrix address. Its stdout and
 * stderr are kept in memory so the test can prove the number never reaches
 * the app log.
 *
 * The fake Bitrix (PHONE_SEARCH_FAKE_BITRIX_URL, a synthetic loopback
 * inbound-webhook address set by the CI job) answers only
 * crm.duplicate.findbycomm, with the reply shapes of the Bitrix docs (U1
 * check, 28 November 2026): {"result":{"LEAD":[ids]}} when found and
 * {"result":[]} when not; on demand an HTTP 400 ACCESS_DENIED error or no
 * answer at all (the app's 3 s timer must give up). It records every
 * request: method, path and query, headers, body.
 *
 * Proves:
 *   (a) Sales, switch On, finds an own Lead whose number is held ONLY in the
 *       fake Bitrix: the Bitrix id is mapped to crm_leads through the synced
 *       source_lead_id and source_portal; a Bitrix id the CRM never synced is
 *       silently absent. Both reply shapes are accepted.
 *   (b) a desk person (Purchase) finds the Deal they can open by its booking
 *       contact number, nothing outside their list, and the fake Bitrix
 *       receives NO request.
 *   (c) Bitrix answering an error, or not answering, still shows the Deals,
 *       with the line "Leads could not be checked".
 *   (d) the number is never in a request path, query or header the fake
 *       received (only in the POST body), never in the page address or page
 *       text, and never in the app log.
 *
 * Fixture steps (synthetic, local only): the Accounts-journey entity and its
 * Sales user (as batch5-search.real.e2e.ts), two plain synthetic Deals with a
 * synthetic booking contact each, one Lead owned by Sales stored as the
 * Bitrix sync stores it (no contact row in the CRM), one run Purchase user
 * assigned to the second Deal. The switch is put back as it was. Invented
 * mobiles only (allow-listed for this file in ops/public-mirror/allowlist.json).
 * Skips without a real stack; fails (never skips) when REQUIRE_REAL_STACK=1.
 */

const fixturePassword = process.env.LOCAL_FIXTURE_PASSWORD;
const databaseUrl = process.env.TEST_DATABASE_URL;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const secretKey = process.env.SUPABASE_SECRET_KEY;
const configured = Boolean(fixturePassword && databaseUrl && supabaseUrl && secretKey);

if (process.env.REQUIRE_REAL_STACK === '1' && !configured) {
  throw new Error('REQUIRE_REAL_STACK=1 but LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, the Supabase URL or the secret key is missing: the phone search Bitrix journey must run, not skip.');
}
if (configured && (!isLoopbackUrl(supabaseUrl) || !isLoopbackDatabaseUrl(databaseUrl))) {
  throw new Error('The phone search Bitrix journey runs only against a loopback Supabase stack and database.');
}

/** Synthetic inbound-webhook address of the fake Bitrix (CI sets the same value). */
const FAKE_BITRIX = new URL((process.env.PHONE_SEARCH_FAKE_BITRIX_URL ?? 'http://127.0.0.1:54391/rest/1/ciSyntheticPhoneSearchHook01/').trim());
if (!isLoopbackUrl(FAKE_BITRIX.href) || !/^\/rest\/\d{1,10}\/[A-Za-z0-9_-]{4,128}\/$/.test(FAKE_BITRIX.pathname) || !FAKE_BITRIX.port) {
  throw new Error('PHONE_SEARCH_FAKE_BITRIX_URL must be a loopback inbound-webhook address with a port, ending in "/".');
}
const FAKE_PATH = `${FAKE_BITRIX.pathname}crm.duplicate.findbycomm.json`;
const WEBHOOK_CODE = FAKE_BITRIX.pathname.split('/').filter(Boolean).pop()!;
const APP_PORT = 3102;
const APP = `http://127.0.0.1:${APP_PORT}`;

const ENTITY_ID = 'e0000000-0000-4000-8000-0000000000f0';
const ENTITY_CODE = 'SYNTHETIC_FIN';
const SALES_BRANCH = 'b0000000-0000-4000-8000-0000000000f2';
const SALES = { id: 'a0000000-0000-4000-8000-000000000103', email: 'sales.fin@example.test' } as const;
const PORTAL = 'SYNTHETIC_MEMBER_0001';
const SYNTHETIC_INTAKE_CONFIG = 'c0000000-0000-4000-8000-000000000001';
const noPersist = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } as const;
const db = <T>(fn: Parameters<typeof withDb<T>>[1]) => withDb(databaseUrl!, fn);

/** Invented mobiles. SALES: the Sales Deal's booking contact and, in the fake Bitrix only, the Sales Lead. */
const SALES_MOBILE = '9000000311';
/** The Purchase Deal's booking contact (the fake Bitrix would answer it too, if it were ever asked). */
const DESK_MOBILE = '9000000312';
/** Nowhere: the fake Bitrix answers {"result":[]}. */
const NOBODY_MOBILE = '9000000313';
const MOBILES = [SALES_MOBILE, DESK_MOBILE, NOBODY_MOBILE];
/** Every way the number could be written down: plain, the four forms the client sends, and as typed. */
const numberForms = (m: string) => [m, `+91${m}`, `91${m}`, `0${m}`, `${m.slice(0, 5)} ${m.slice(5)}`];

const TEXT = {
  ph1: 'Matched by mobile number',
  ph4Find: 'Nothing you can see has this mobile number.',
  ph6: 'Leads could not be checked in Bitrix just now. Try again in a minute.',
  ph2Leads: 'Leads matched by mobile number',
};

// ---------------------------------------------------------------------------
// Fake Bitrix on loopback
// ---------------------------------------------------------------------------

type FakeMode = 'answer' | 'error' | 'hang';

interface FakeRequest {
  method: string;
  /** Path and query exactly as received. */
  target: string;
  headers: string;
  body: string;
}

interface FakeBitrix {
  requests: FakeRequest[];
  mode: FakeMode;
  /** Plain 10-digit mobile -> Bitrix Lead ids that hold it. */
  leads: Map<string, number[]>;
  close(): Promise<void>;
}

const SYNTHETIC_TIME = { start: 1790000000.1, finish: 1790000000.2, duration: 0.1, processing: 0.05 };

async function startFakeBitrix(): Promise<FakeBitrix> {
  const fake: Omit<FakeBitrix, 'close'> = { requests: [], mode: 'answer', leads: new Map() };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      fake.requests.push({ method: req.method ?? '', target: req.url ?? '', headers: JSON.stringify(req.headers), body });
      const reply = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method !== 'POST' || req.url !== FAKE_PATH) {
        reply(404, { error: 'ERROR_METHOD_NOT_FOUND', error_description: 'Method not found!' });
        return;
      }
      // No answer at all: the app's 3 s timer must give up (the socket is closed with the server).
      if (fake.mode === 'hang') return;
      if (fake.mode === 'error') {
        reply(400, { error: 'ACCESS_DENIED', error_description: 'Access denied.' });
        return;
      }
      let values: unknown;
      try {
        values = (JSON.parse(body) as { values?: unknown }).values;
      } catch {
        values = [];
      }
      const ids = Array.isArray(values) ? [...new Set(values.flatMap((v) => fake.leads.get(String(v)) ?? []))] : [];
      // The two documented shapes: an object with LEAD when found, an empty ARRAY when nothing matches.
      reply(200, ids.length > 0 ? { result: { LEAD: ids }, time: SYNTHETIC_TIME } : { result: [], time: SYNTHETIC_TIME });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(FAKE_BITRIX.port), '127.0.0.1', () => resolve());
  });
  return Object.assign(fake, {
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
}

// ---------------------------------------------------------------------------
// The app under test, with the fake Bitrix address (and nothing else changed)
// ---------------------------------------------------------------------------

interface App {
  /** Everything the app printed so far (stdout and stderr). */
  log(): string;
  stop(): Promise<void>;
}

async function startApp(crmRoot: string): Promise<App> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...nextServerTestEnv({
      APP_ENV: 'local',
      NEXT_PUBLIC_SITE_URL: APP,
      NEXT_TELEMETRY_DISABLED: '1',
      BITRIX_WEBHOOK_BASE_URL: FAKE_BITRIX.href,
    }),
  };
  // The look-up's runtime gate refuses APP_ENV=local together with any Vercel environment.
  delete env.VERCEL_ENV;
  const child = spawn(
    process.execPath,
    [join(crmRoot, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '--port', String(APP_PORT), '--hostname', '127.0.0.1'],
    { cwd: crmRoot, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  let exited = false;
  const exit = new Promise<void>((resolve) =>
    child.once('exit', () => {
      exited = true;
      resolve();
    }),
  );
  const signal = (name: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, name);
    } catch {
      // Already gone.
    }
  };
  const stop = async () => {
    if (exited) return;
    signal('SIGTERM');
    await Promise.race([exit, sleep(10_000)]);
    if (!exited) {
      signal('SIGKILL');
      await Promise.race([exit, sleep(5_000)]);
    }
  };
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (exited) throw new Error('The phone search app (next start on 3102) exited before it was ready. Was `npm run build` run first?');
    try {
      const response = await fetch(`${APP}/sign-in`, { redirect: 'manual' });
      if (response.status < 500) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error('The phone search app (next start on 3102) did not answer within 120 s.');
    }
    await sleep(1_000);
  }
  return { log: () => out, stop };
}

// ---------------------------------------------------------------------------
// Synthetic fixture steps
// ---------------------------------------------------------------------------

async function loadFixture(fixtureFile: string) {
  await db(async (client) => {
    const { rows } = await client.query<{ environment: string }>('select environment from public.deployment_settings where id');
    expect(rows[0]?.environment, "the phone search journey needs the 'test' deployment environment").toBe('test');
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
    // The look-up needs exactly one enabled Bitrix intake config (the synthetic one).
    const configs = await client.query<{ id: string; portal: string }>(
      `select id, portal_member_id as portal from public.integration_intake_config where source_system = 'bitrix' and enabled`,
    );
    expect(configs.rows, 'exactly one enabled Bitrix intake config: the synthetic one').toEqual([{ id: SYNTHETIC_INTAKE_CONFIG, portal: PORTAL }]);
    // An earlier run on the same stack: its contact rows with these numbers and Sales' count rows go.
    await client.query(
      `delete from public.booking_version_contacts c using public.deals d
       where d.id = c.deal_id and d.reference like 'SYN-PSB-%' and c.mobile = any ($1::text[])`,
      [MOBILES],
    );
    await client.query('delete from public.phone_search_log where user_id = $1', [SALES.id]);
  });
}

/** A plain synthetic Deal owned by Sales whose draft booking version holds this contact mobile. */
async function dealWithContact(reference: string, title: string, mobile: string): Promise<string> {
  return db(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id) values ($1, $2, $3, $4, $5) returning id`,
      [ENTITY_ID, SALES_BRANCH, reference, title, SALES.id],
    );
    const dealId = rows[0]!.id;
    const version = await client.query<{ id: string }>(
      `insert into public.booking_versions (deal_id, legal_entity_id, branch_id, version_no, created_by, status)
       select d.id, d.legal_entity_id, d.branch_id, 1, d.owner_user_id, 'draft' from public.deals d where d.id = $1 returning id`,
      [dealId],
    );
    await client.query(
      `insert into public.booking_version_contacts (booking_version_id, legal_entity_id, deal_id, contact_name, mobile, booking_for, updated_by)
       select v.id, v.legal_entity_id, v.deal_id, 'Synthetic Contact', $2, 'individual', v.created_by from public.booking_versions v where v.id = $1`,
      [version.rows[0]!.id, mobile],
    );
    return dealId;
  });
}

/** A Lead header owned by Sales, as the Bitrix sync stores it (same steps as batch5-search.real.e2e.ts). No contact row. */
async function bitrixLead(sourceLeadId: number, title: string): Promise<string> {
  const admin = createClient(supabaseUrl!, secretKey!, { auth: noPersist });
  const recorded = await admin.rpc('integration_record_bitrix_event', { p_member_id: PORTAL, p_event_type: 'ONCRMLEADADD', p_deal_id: sourceLeadId, p_source_ts: Math.floor(Date.now() / 1000) });
  if (recorded.error) throw new Error(`inbox ONCRMLEADADD: ${recorded.error.message}`);
  const inboxId = (recorded.data as { inboxId: string }).inboxId;
  return db(async (client) => {
    await client.query(
      `select public.integration_manifest_close(m.id, 'phone-search-bitrix') from public.intake_manifests m
       where m.config_id = $1 and m.source_object = 'lead' and m.status = 'active'`,
      [SYNTHETIC_INTAKE_CONFIG],
    );
    const { rows: m } = await client.query<{ r: { manifestId: string } }>(
      `select public.integration_manifest_create($1, 'lead', 'WEBFORM', $2::date,
         $2::date::timestamp at time zone 'Asia/Kolkata', ($2::date::timestamp at time zone 'Asia/Kolkata') + interval '1 day',
         $3::bigint[], 'phone-search-bitrix') as r`,
      [SYNTHETIC_INTAKE_CONFIG, istToday(), [sourceLeadId]],
    );
    const { rows } = await client.query<{ id: string }>(
      `insert into public.crm_leads (legal_entity_id, branch_id, reference, title, owner_user_id, source_portal, source_lead_id,
         source_status_id, source_id_code, source_created_at, source_modified_at, last_synced_at, last_verified_at, intake_inbox_id, manifest_id)
       values ($1, $2, 'BXL-' || $3::bigint, $4, $5, $6, $3, 'NEW', 'WEBFORM', now(), now(), now(), now(), $7, $8) returning id`,
      [ENTITY_ID, SALES_BRANCH, sourceLeadId, title, SALES.id, PORTAL, inboxId, m[0]!.r.manifestId],
    );
    expect(rows, `synthetic Bitrix Lead BXL-${sourceLeadId}`).toHaveLength(1);
    return rows[0]!.id;
  });
}

/** A run Purchase user in the Sales branch, assigned (purchase) to one Deal. */
async function purchaseUserOn(dealId: string, tag: string): Promise<string> {
  const email = `phone-search.purchase.${tag}@example.test`;
  const admin = createClient(supabaseUrl!, secretKey!, { auth: noPersist });
  const created = await admin.auth.admin.createUser({ email, password: fixturePassword!, email_confirm: true });
  if (created.error) throw new Error(`could not create ${email}: ${created.error.message}`);
  const id = created.data.user!.id;
  await db(async (client) => {
    await client.query(`insert into public.staff_profiles (user_id, display_name, work_email, status, activated_at) values ($1, $2, $3, 'active', now())`, [id, `Synthetic Purchase ${tag}`, email]);
    await client.query(`insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status) values ($1, $2, $3, 'purchase', 'active')`, [id, ENTITY_ID, SALES_BRANCH]);
    await client.query(
      `insert into public.deal_assignments (deal_id, legal_entity_id, user_id, assignment_kind, assigned_by)
       select d.id, d.legal_entity_id, $2, 'purchase', $3 from public.deals d where d.id = $1`,
      [dealId, id, SALES.id],
    );
  });
  return email;
}

async function readSwitch(): Promise<boolean> {
  return db(async (client) => (await client.query<{ on: boolean }>('select phone_search as on from public.workflow_settings where id')).rows[0]!.on);
}

async function setSwitch(on: boolean) {
  await db(async (client) => {
    await client.query('begin');
    try {
      await client.query(`select set_config('tripnavigate.change_reason', 'phone-search-bitrix.real.e2e.ts: synthetic switch for the run', true)`);
      await client.query('update public.workflow_settings set phone_search = $1 where id', [on]);
      await client.query('commit');
    } catch (e) {
      await client.query('rollback');
      throw e;
    }
  });
}

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

async function signInAndEnrol(browser: Browser, email: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: APP });
  const page = await context.newPage();
  await signInViaUi(page, email, fixturePassword!);
  await enrolTotpViaUi(page);
  await expect(page).toHaveURL(/\/app$/);
  return page;
}

/** The find box is named for what the person may search: Sales gets Leads too, a desk person (no Leads) Deals only. */
const FIND_LEADS = 'Find a Deal or Lead';
const FIND_DEALS = 'Find a Deal';
type FindLabel = typeof FIND_LEADS | typeof FIND_DEALS;

/** Opens the find box, types the number, and waits until the answer (rows, nothing, or the Leads line) shows. */
async function findByPhone(page: Page, typed: string, label: FindLabel = FIND_LEADS): Promise<Locator> {
  // A short click timeout: a missing or renamed find box fails here, not at the 10-minute test timeout.
  await page.getByRole('button', { name: label, exact: true }).filter({ visible: true }).first().click({ timeout: 30_000 });
  const dialog = page.getByRole('dialog', { name: label, exact: true });
  await expect(dialog).toBeVisible();
  const box = dialog.getByRole('combobox', { name: 'Search' });
  await box.fill(typed);
  await expect(
    dialog.locator('[data-slot="quick-search-matched-by"], [data-slot="quick-search-empty"], [data-slot="notice"]').first(),
  ).toBeVisible({ timeout: 30_000 });
  return dialog;
}

async function closeFind(page: Page, label: FindLabel = FIND_LEADS) {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: label, exact: true })).toHaveCount(0);
}

const options = (dialog: Locator, group: 'Deals' | 'Leads') => dialog.getByRole('group', { name: group }).getByRole('option');
const pageText = (page: Page) => page.evaluate(() => document.body.innerText);

/** The number in none of its written forms: not in the page text outside the field, not in the address. */
async function expectNumberNotShown(page: Page, mobile: string) {
  const text = await pageText(page);
  for (const form of numberForms(mobile)) {
    expect(text, 'the number is not in the page text').not.toContain(form);
    expect(page.url(), 'the number is not in the address').not.toContain(form);
  }
}

test.describe('Phone search through the real stack and a fake Bitrix on loopback (T-E-10)', () => {
  test.skip(!configured, 'Real local Supabase stack not configured (LOCAL_FIXTURE_PASSWORD, TEST_DATABASE_URL, Supabase URL and secret key).');
  test.describe.configure({ mode: 'serial' });

  test('Sales finds an own Lead held only in Bitrix; a desk person finds a Deal and Bitrix is never asked; a Bitrix error or timeout keeps the Deals; the number stays in the POST body', async ({ browser }, testInfo) => {
    test.setTimeout(600_000);
    const tag = String(Date.now()).slice(-8);
    const crmRoot = join(testInfo.project.testDir, '..', '..');
    const fixtureFile = join(crmRoot, 'supabase', 'fixtures', 'journeys', 'accounts_journey.sql');
    const leadBitrixId = 890_000_000 + Number(tag.slice(-6));
    /** A Lead id the fake Bitrix knows but the CRM never synced: silently absent. */
    const unsyncedBitrixId = 990_000_000 + Number(tag.slice(-6));

    const fake = await startFakeBitrix();
    let app: App | null = null;
    let switchWas: boolean | null = null;
    try {
      const fixture = await test.step('fixture: Sales, two Deals with a booking contact each, a Lead known to Bitrix only by number, a Purchase user on one Deal', async () => {
        await loadFixture(fixtureFile);
        const salesDeal = { reference: `SYN-PSB-${tag}-S`, id: '' };
        salesDeal.id = await dealWithContact(salesDeal.reference, `Synthetic phone search Sales deal ${tag}`, SALES_MOBILE);
        const deskDeal = { reference: `SYN-PSB-${tag}-P`, id: '' };
        deskDeal.id = await dealWithContact(deskDeal.reference, `Synthetic phone search desk deal ${tag}`, DESK_MOBILE);
        const leadId = await bitrixLead(leadBitrixId, `Synthetic phone search enquiry ${tag}`);
        const purchaseEmail = await purchaseUserOn(deskDeal.id, tag);
        // The CRM holds no contact row with the Sales number on any Lead: only the fake Bitrix knows it.
        const contacts = await db(async (client) =>
          (await client.query<{ n: number }>(
            `select count(*)::int as n from public.quotation_version_contacts c
             join public.quotation_versions v on v.id = c.quotation_version_id join public.quotations q on q.id = v.quotation_id
             where c.mobile = $1 and q.lead_id is not null`,
            [SALES_MOBILE],
          )).rows[0]!.n,
        );
        expect(contacts, 'no Lead contact in the CRM holds the Sales number').toBe(0);
        fake.leads.set(SALES_MOBILE, [leadBitrixId, unsyncedBitrixId]);
        fake.leads.set(DESK_MOBILE, [leadBitrixId]);
        return { salesDeal, deskDeal, leadId, purchaseEmail };
      });
      switchWas = await readSwitch();
      await setSwitch(true);

      app = await test.step('start the app with the fake Bitrix address (production build, port 3102)', () => startApp(crmRoot));

      const sales = await signInAndEnrol(browser, SALES.email);
      const lead = `BXL-${leadBitrixId}`;

      await test.step('(a) Sales, find box: the Deal by its booking contact and the Lead found only through Bitrix', async () => {
        const before = sales.url();
        const asked = fake.requests.length;
        const dialog = await findByPhone(sales, `+91 ${SALES_MOBILE.slice(0, 5)} ${SALES_MOBILE.slice(5)}`);
        await expect(dialog.locator('[data-slot="quick-search-matched-by"]')).toHaveText(TEXT.ph1);
        await expect(options(dialog, 'Deals')).toHaveCount(1);
        await expect(options(dialog, 'Deals')).toContainText(fixture.salesDeal.reference);
        await expect(options(dialog, 'Leads')).toHaveCount(1);
        await expect(options(dialog, 'Leads')).toContainText(lead);
        await expect(dialog).not.toContainText(`BXL-${unsyncedBitrixId}`);
        await expect(dialog.getByRole('status')).toHaveText('2 matches by mobile number.');
        await expect(dialog).not.toContainText(TEXT.ph6);
        // One request: a POST to the one read method, the four number forms in the body only.
        expect(fake.requests.length - asked).toBe(1);
        const request = fake.requests.at(-1)!;
        expect(request.method).toBe('POST');
        expect(request.target).toBe(FAKE_PATH);
        expect(JSON.parse(request.body)).toEqual({
          type: 'PHONE',
          entity_type: 'LEAD',
          values: [SALES_MOBILE, `+91${SALES_MOBILE}`, `91${SALES_MOBILE}`, `0${SALES_MOBILE}`],
        });
        expect(sales.url()).toBe(before);
        await expectNumberNotShown(sales, SALES_MOBILE);
        // The Lead opens from the result.
        await options(dialog, 'Leads').first().click();
        await expect(sales).toHaveURL(new RegExp(`/app/leads/${fixture.leadId}`));
      });

      await test.step('(a) Sales, Leads list box: the same Lead, by the plain number, matched by mobile number', async () => {
        const asked = fake.requests.length;
        await sales.goto('/app/leads');
        await sales.getByRole('searchbox', { name: 'Search leads', exact: true }).fill(SALES_MOBILE);
        await sales.getByRole('button', { name: 'Search', exact: true }).click();
        const results = sales.locator('[data-slot="search-results"]');
        await expect(results).toBeVisible({ timeout: 30_000 });
        await expect(results).not.toHaveAttribute('aria-busy', 'true', { timeout: 30_000 });
        await expect(results.locator('caption')).toHaveText(TEXT.ph2Leads);
        await expect(results.getByRole('row').filter({ hasText: lead })).toHaveCount(1);
        await expect(results.getByRole('row').filter({ hasText: 'BXL-' })).toHaveCount(1);
        await expect(results).not.toContainText(TEXT.ph6);
        expect(fake.requests.length - asked).toBe(1);
        await expectNumberNotShown(sales, SALES_MOBILE);
      });

      await test.step('(a) "no match" reply {"result":[]}: nothing found, and no "could not be checked" line', async () => {
        await sales.goto('/app');
        const asked = fake.requests.length;
        const dialog = await findByPhone(sales, NOBODY_MOBILE);
        await expect(dialog.locator('[data-slot="quick-search-empty"]')).toContainText(TEXT.ph4Find);
        await expect(dialog.getByRole('option')).toHaveCount(0);
        await expect(dialog).not.toContainText(TEXT.ph6);
        expect(fake.requests.length - asked).toBe(1);
        await expectNumberNotShown(sales, NOBODY_MOBILE);
        await closeFind(sales);
      });

      for (const mode of ['error', 'hang'] as const) {
        await test.step(`(c) Bitrix ${mode === 'error' ? 'answers HTTP 400 ACCESS_DENIED' : 'does not answer (3 s timer)'}: the Deal still shows, with the Leads line`, async () => {
          fake.mode = mode;
          const asked = fake.requests.length;
          const started = Date.now();
          const dialog = await findByPhone(sales, SALES_MOBILE);
          await expect(dialog.locator('[data-slot="notice"]')).toContainText(TEXT.ph6);
          await expect(options(dialog, 'Deals')).toHaveCount(1);
          await expect(options(dialog, 'Deals')).toContainText(fixture.salesDeal.reference);
          await expect(dialog.getByRole('group', { name: 'Leads' })).toHaveCount(0);
          if (mode === 'hang') expect(Date.now() - started, 'the app waited for its 3 s timer').toBeGreaterThanOrEqual(3_000);
          expect(fake.requests.length - asked).toBe(1);
          await expectNumberNotShown(sales, SALES_MOBILE);
          await closeFind(sales);
          fake.mode = 'answer';
        });
      }

      await test.step('(b) Purchase finds the Deal they can open by its booking contact; nothing outside their list; Bitrix gets no request', async () => {
        const purchase = await signInAndEnrol(browser, fixture.purchaseEmail);
        const asked = fake.requests.length;
        // A desk person searches Deals only: the find box says so, and there is no Lead search to open.
        await expect(purchase.getByRole('button', { name: FIND_DEALS, exact: true }).filter({ visible: true }).first()).toBeVisible();
        await expect(purchase.getByRole('button', { name: FIND_LEADS, exact: true })).toHaveCount(0);
        // The Sales Deal is not on Purchase's list: nothing, not even a hint that it exists.
        let dialog = await findByPhone(purchase, SALES_MOBILE, FIND_DEALS);
        await expect(dialog.locator('[data-slot="quick-search-empty"]')).toContainText(TEXT.ph4Find);
        await expect(dialog.getByRole('option')).toHaveCount(0);
        await expect(dialog).not.toContainText(TEXT.ph6);
        await closeFind(purchase, FIND_DEALS);
        dialog = await findByPhone(purchase, DESK_MOBILE, FIND_DEALS);
        await expect(options(dialog, 'Deals')).toHaveCount(1);
        await expect(options(dialog, 'Deals')).toContainText(fixture.deskDeal.reference);
        await expect(dialog.getByRole('group', { name: 'Leads' })).toHaveCount(0);
        await expect(dialog).not.toContainText(TEXT.ph6);
        await expect(dialog).not.toContainText(lead);
        // The server answered after any look-up it would have made: none was made.
        expect(fake.requests.length - asked, 'no request reached the fake Bitrix for a desk person').toBe(0);
        await expectNumberNotShown(purchase, DESK_MOBILE);
        await options(dialog, 'Deals').first().click();
        await expect(purchase).toHaveURL(new RegExp(`/app/deals/${fixture.deskDeal.id}`));
      });
    } finally {
      if (switchWas !== null) await setSwitch(switchWas);
      await app?.stop();
      await fake.close();
    }

    await test.step('(d) the number never left the POST body: not in any path, query or header the fake Bitrix saw, not in the app log', async () => {
      expect(fake.requests.length, 'Sales asked Bitrix five times; Purchase never').toBe(5);
      for (const request of fake.requests) {
        expect(new URL(request.target, FAKE_BITRIX).search, 'no query string').toBe('');
        for (const mobile of MOBILES) {
          for (const form of numberForms(mobile)) {
            expect(request.target, 'the number is not in the request path').not.toContain(form);
            expect(request.headers, 'the number is not in a request header').not.toContain(form);
          }
        }
      }
      expect(fake.requests.some((r) => r.body.includes(SALES_MOBILE)), 'the number did travel, in the POST body').toBe(true);
      const log = app!.log();
      expect(log, 'the app log was captured').toMatch(/Ready|Local/);
      for (const mobile of MOBILES) {
        for (const form of numberForms(mobile)) expect(log, 'the number is not in the app log').not.toContain(form);
      }
      expect(log, 'the webhook address is not in the app log').not.toContain(WEBHOOK_CODE);
    });
  });
});
