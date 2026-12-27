import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type Browser, type Page, expect, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { challengeViaUi, signInViaUi, totpCode } from '../helpers/browser-journey';
import { Counter, record } from './click-count-harness';
import {
  FLIGHT, HOTEL, USERS, VISA, type UserKey, approvedDeal, asUser, configured, entityId, freshDeal,
  istToday, prepareUsers, putObject, q, restoreSwitches3, saveSwitches3, session, sha, stamp, supplierConfirmedHotel, switchesOn3, ticketBatch,
} from './acc3-real-support';

/**
 * UX redesign R0, build plan 4.9: the "before" click counts, measured on the
 * untouched branch (production build, disposable local Supabase stack,
 * synthetic data). Every journey starts on Home right after sign-in and
 * reaches its goal only by clicking and typing as a person would; the set-up
 * before it (Deals, bookings, tasks, receipts) is SYNTHETIC FIXTURE STEPS
 * through the database commands the screens call, as the other real journeys
 * do, and is not counted.
 *
 * Results: one line per journey in test-results/click-counts.jsonl and in the
 * test output as a table row (journey | slice | clicks | typed fields | page
 * loads | screens | scrolls | source). The same file is run again when each
 * slice is frozen, for the "after" numbers.
 */

test.skip(!configured, 'needs the real local stack (TEST_DATABASE_URL, Supabase URL and keys)');
test.setTimeout(10 * 60_000);
test.use({ actionTimeout: 30_000, viewport: { width: 1280, height: 860 } });

const RESULTS = join(import.meta.dirname, '..', '..', 'test-results', 'click-counts.jsonl');
const SUPER_ID = 'a0000000-0000-4000-8000-000000000007';
const SUPER_EMAIL = 'admin.jodhpur@example.test';
const REASON = 'Synthetic: R0 click-count journey on the local stack';
const PDF = { name: 'synthetic-file.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% synthetic click-count file\n') };

let secrets: Record<UserKey, string>;
let superSecret: string;

test.beforeAll(async () => {
  await saveSwitches3();
  secrets = await prepareUsers();
  await switchesOn3({ changes: true, serviceChanges: true });
  superSecret = await enrolSuperAdmin();
});
test.afterAll(async () => {
  await restoreSwitches3();
});

/** The fixture Super Admin (seed-local) gets a fresh TOTP factor; returns its secret. */
async function enrolSuperAdmin(): Promise<string> {
  const password = process.env.LOCAL_FIXTURE_PASSWORD;
  expect(password, 'LOCAL_FIXTURE_PASSWORD (seed-local) is needed for the Super Admin').toBeTruthy();
  await q('delete from auth.mfa_factors where user_id = $1', [SUPER_ID]);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_PUBLISHABLE_KEY;
  const c = createClient(url!, key!, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  const signed = await c.auth.signInWithPassword({ email: SUPER_EMAIL, password: password! });
  if (signed.error) throw new Error('Super Admin sign-in failed');
  const enrolled = await c.auth.mfa.enroll({ factorType: 'totp', friendlyName: `r0-clicks-${Date.now()}` });
  if (enrolled.error) throw new Error('Super Admin TOTP enrolment failed');
  const verified = await c.auth.mfa.challengeAndVerify({ factorId: enrolled.data.id, code: await totpCode(enrolled.data.totp.secret) });
  if (verified.error) throw new Error('Super Admin TOTP verification failed');
  await c.auth.signOut({ scope: 'local' });
  return enrolled.data.totp.secret;
}

async function signedIn(browser: Browser, who: UserKey | 'super'): Promise<Page> {
  if (who !== 'super') return (await session(browser, who, secrets)).page;
  const page = await (await browser.newContext()).newPage();
  await signInViaUi(page, SUPER_EMAIL, process.env.LOCAL_FIXTURE_PASSWORD!);
  await challengeViaUi(page, superSecret);
  await expect(page).toHaveURL(/\/app/);
  return page;
}

let current: Page | undefined;
test.afterEach(async ({}, info) => {
  // On a failure, print what the person's page showed (the default page fixture is not the journey's page).
  if (info.status !== info.expectedStatus && current) {
    console.log(`--- ${info.title}: ${current.url()}\n${await current.locator('main').ariaSnapshot().catch(() => '(no main)')}`);
  }
  current = undefined;
});

/** Opens Home and starts counting there. */
async function fromHome(page: Page, journey: string, slice: string): Promise<Counter> {
  current = page;
  await page.goto('/app');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const c = new Counter(page, journey, slice);
  c.start();
  return c;
}

// A menu link's accessible name may end with its count (", 3 waiting"); match the label up to that.
const escapeRe = (text: string) => text.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: new RegExp('^' + escapeRe(name) + '(,|$)') });
const finish = (c: Counter) => console.log(record(RESULTS, c.counts));

/**
 * Declutter (build contract section 2): a journey whose screens are now a closed area is not counted any more.
 * Its test proves instead that the menu has no link to it and that the address answers "Page not found"
 * (never the sign-in page).
 */
async function expectClosed(page: Page, paths: string[], menuNames: string[] = []) {
  for (const name of menuNames) await expect(menu(page, name), `no menu link ${name}`).toHaveCount(0);
  for (const path of paths) {
    await page.goto(path);
    await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
    await expect(page, path).not.toHaveURL(/\/sign-in/);
  }
}

/** Home → Deals → search the reference → open the Deal (the "today" way to reach a known Deal). */
async function openDealBySearch(c: Counter, page: Page, reference: string) {
  await c.click(menu(page, 'Deals'), 'menu Deals');
  await c.fill(page.getByRole('searchbox', { name: 'Search deals' }), reference, 'Deal reference');
  await c.click(page.getByRole('button', { name: 'Search', exact: true }), 'Search');
  await c.click(page.getByRole('link', { name: new RegExp(reference) }).first(), `open Deal ${reference}`);
  await expect(page).toHaveURL(/\/app\/deals\/[0-9a-f-]{36}/);
}

// ---------------------------------------------------------------- R1 Menu and Settings

test('R1 Super Admin: Settings › Accounts is open again, Tally mapping stays closed (issues batch 6; not counted)', async ({ browser }) => {
  // Declutter (contract section 2, `accounts_settings`) closed Settings › Accounts in release 1; issues batch 6
  // (contract section 9) reopens it with the Bills block. Tally mapping stays a closed area. The Tally switch rule
  // stays covered by tests/db/acc2d-tally-notices.test.ts and the Tally suites.
  const page = await signedIn(browser, 'super');
  current = page;
  await page.goto('/app');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true }).click();
  const areas = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(areas.getByRole('link', { name: 'Features', exact: true })).toBeVisible();
  await expect(areas.getByRole('link', { name: 'Accounts', exact: true })).toHaveAttribute('href', '/app/admin/accounts');
  await page.goto('/app/admin/accounts');
  await expect(page.getByText('Page not found', { exact: true })).toHaveCount(0);
  await expect(page).not.toHaveURL(/\/sign-in/);
  await expectClosed(page, ['/app/admin/accounts/tally-mapping']);
});

test('R1 Super Admin switches a customer message on', async ({ browser }) => {
  const page = await signedIn(browser, 'super');
  const c = await fromHome(page, 'Super Admin switches a customer message on', 'R1');
  await c.click(menu(page, 'Settings'), 'menu Settings');
  await c.click(page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Features', exact: true }), 'Settings tab Features');
  await c.click(page.getByRole('link', { name: 'Open Customer messages' }), 'Open Customer messages');
  await c.click(page.getByRole('button', { name: 'Turn on: Booking confirmed by E-mail' }), 'Turn on (Booking confirmed, E-mail)');
  const dialog = page.getByRole('dialog', { name: 'Turn on: Booking confirmed by E-mail' });
  await c.fill(dialog.getByLabel('Reason'), REASON, 'Reason');
  await c.click(dialog.getByRole('button', { name: 'Turn on', exact: true }), 'Turn on (confirm)');
  await expect(page.getByRole('status').filter({ hasText: /Saved/ }).first()).toBeVisible();
  finish(c);
});

test('R1 Super Admin changes a Features switch', async ({ browser }) => {
  const before = (await q<{ on: boolean }>('select intake_prompt_enabled as on from public.workflow_settings where id'))[0]!.on;
  const page = await signedIn(browser, 'super');
  const c = await fromHome(page, 'Super Admin changes a Features switch', 'R1');
  await c.click(menu(page, 'Settings'), 'menu Settings');
  await c.click(page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Features', exact: true }), 'Settings tab Features');
  const title = 'Count of won deals with no booking (on Home)';
  await c.click(page.getByRole('button', { name: `Change ${title}` }), 'Change');
  const form = page.getByRole('form', { name: `Change ${title}` });
  await c.click(form.getByRole('radio', { name: before ? 'Off' : 'On' }), before ? 'Off' : 'On');
  await c.fill(form.getByLabel('Why are you changing it?'), REASON, 'Why are you changing it?');
  await c.click(form.getByRole('button', { name: 'Review change' }), 'Review change');
  await c.click(form.getByRole('button', { name: `Turn ${title} ${before ? 'off' : 'on'}` }), 'Turn on/off');
  await expect(page.getByRole('status').filter({ hasText: 'Recorded with your name and reason.' })).toBeVisible();
  finish(c);
  await asUser(SUPER_ID, 'select public.admin_set_workflow_setting($1, $2, $3) as r', ['intake_prompt_enabled', before, REASON]).catch(() => undefined);
});

test('R1 Accounts: the supplier lists are closed (declutter; not counted)', async ({ browser }) => {
  // Declutter (contract section 2): Hotel go-ahead, Supplier payments, Supplier invoices and Company funding are
  // closed areas; the package approval gives the hotels their go-ahead and payments made are tracked on the tasks.
  // Old rules: tests/db/purchase-workflow.test.ts and tests/db/supplier-money.test.ts.
  const page = await signedIn(browser, 'accA');
  current = page;
  await page.goto('/app');
  await expect(menu(page, 'Packages to approve')).toBeVisible();
  // Payment approval (batch 3): Supplier payments has its own switch gate now (tests/e2e/pa-payment-approval.real.e2e.ts
  // and dc-hidden-routes.real.e2e.ts); the other three stay closed areas.
  await expectClosed(page, ['/app/accounts/go-ahead', '/app/accounts/supplier-invoices', '/app/accounts/funding'],
    ['Hotel go-ahead', 'Supplier invoices', 'Company funding']);
});

// ---------------------------------------------------------------- R2 Sales

test('R2 Sales finds today\'s Deal and reaches the work', async ({ browser }) => {
  const { reference } = await approvedDeal('R0CCFIND', 1);
  const page = await signedIn(browser, 'sales');
  const c = await fromHome(page, 'Sales finds today\'s Deal and reaches the work', 'R2');
  await openDealBySearch(c, page, reference);
  // R2 (owner decision): the Deal's Sales owner lands on Services and tasks when the Deal has services, so the work is
  // reached without a tab click. The tab link still carries ?tab=services.
  const servicesTab = page.getByRole('navigation', { name: 'Deal sections' }).getByRole('link', { name: 'Services and tasks' });
  await expect(servicesTab).toHaveAttribute('aria-current', 'page');
  await expect(servicesTab).toHaveAttribute('href', /\?tab=services$/);
  await expect(page.locator('#services-sold')).toBeVisible();
  finish(c);
});

test('R2 Sales starts Book now', async ({ browser }) => {
  const reference = `R0CCBOOK-${stamp}`;
  await freshDeal(reference);
  const page = await signedIn(browser, 'sales');
  const c = await fromHome(page, 'Sales starts Book now', 'R2');
  await openDealBySearch(c, page, reference);
  await c.click(page.getByRole('button', { name: 'Start booking', exact: true }), 'Start booking');
  await expect(page).toHaveURL(/\/book\/travellers/);
  finish(c);
});

test('R2 Sales records a customer payment claim', async ({ browser }) => {
  const reference = `R0CCCLAIM-${stamp}`;
  const dealId = await freshDeal(reference);
  await asUser(USERS.sales.id, 'select public.booking_open_draft($1) as r', [dealId]);
  const page = await signedIn(browser, 'sales');
  const c = await fromHome(page, 'Sales records a customer payment claim', 'R2');
  await openDealBySearch(c, page, reference);
  // R2 (design plan 2.4 "Deal › Money", SL-3): the claim starts from the Deal's Money tab. "Tell Accounts about a
  // payment" opens the same Book now claim form (unchanged fields and server action) in a dialog. The Book now step 3
  // path still exists; this journey measures the redesigned one.
  await c.click(page.getByRole('navigation', { name: 'Deal sections' }).getByRole('link', { name: 'Money' }), 'Deal tab Money');
  await expect(page).toHaveURL(/tab=money/);
  await c.click(page.getByRole('button', { name: 'Tell Accounts about a payment' }), 'Tell Accounts about a payment');
  const dialog = page.getByRole('dialog', { name: 'Tell Accounts about a payment' });
  const form = dialog.getByRole('form', { name: 'Tell Accounts about a payment' });
  await c.select(form.getByLabel('How they paid'), { label: 'Cash' }, 'How they paid');
  await c.fill(form.getByLabel(/^Amount/), '25000', 'Amount');
  await c.fill(form.getByLabel('Paid on'), istToday(), 'Paid on');
  await c.fill(form.getByLabel('Paid by'), 'Synthetic Payer', 'Paid by');
  await c.click(form.getByRole('button', { name: 'Send to Accounts' }), 'Send to Accounts');
  await expect(page.getByRole('status').filter({ hasText: /Accounts/ }).first()).toBeVisible();
  finish(c);
});

test('R2 Sales requests a change after confirmation', async ({ browser }) => {
  const { dealId, reference } = await approvedDeal('R0CCCHG', 2);
  await supplierConfirmedHotel(dealId);
  const page = await signedIn(browser, 'sales');
  const c = await fromHome(page, 'Sales requests a change after confirmation (to the change form)', 'R2');
  await openDealBySearch(c, page, reference);
  // R2: the Sales owner lands on Services and tasks (default tab); "Request a change" sits in the Services sold header.
  await expect(page.getByRole('navigation', { name: 'Deal sections' }).getByRole('link', { name: 'Services and tasks' })).toHaveAttribute('aria-current', 'page');
  await c.click(page.getByRole('button', { name: 'Request a change' }).first(), 'Request a change');
  const dialog = page.getByRole('dialog', { name: 'Request a change' });
  await c.click(dialog.getByRole('group', { name: 'Which confirmed services change?' }).getByRole('checkbox').first(), 'tick the service');
  await c.fill(dialog.getByLabel('What changes'), 'Synthetic: one more night.', 'What changes');
  await c.fill(dialog.getByLabel('Why'), 'Synthetic: the customer asked.', 'Why');
  await c.click(dialog.getByRole('button', { name: 'Start the change' }), 'Start the change');
  await c.click(page.getByRole('button', { name: /^Start the change in the booking for / }).first(), 'Start the change in the booking');
  await c.click(page.getByRole('link', { name: 'Fill in and send the change' }).first(), 'Fill in and send the change');
  await expect(page).toHaveURL(/\/book\//);
  await expect(page.getByRole('button', { name: 'Send change' })).toBeVisible();
  // Not counted further: editing the frozen Book now form and sending needs a new customer acceptance file, and the
  // fixture booking (acc2 helper) leaves step 1 incomplete, so "Send change" stays disabled on this stack. The count
  // stops where the redesign changes the path (Deal page → Book now in change mode).
  finish(c);
});

// ---------------------------------------------------------------- R3 Desks and Manager

async function hotelTaskReady(slot: number) {
  const deal = await approvedDeal('R0CCPUR', slot);
  const supplier = `R0 Synthetic Stays ${stamp}-${slot}`;
  await asUser(USERS.purchase.id, 'select public.supplier_create($1, $2::jsonb) as r', [await entityId(), JSON.stringify({
    name: supplier, serviceTypes: ['hotel'], city: 'Synthetic City', contactName: null, contactPhone: null, contactEmail: 'desk@example.test',
    paymentTerms: null, supplierKind: 'direct' })]);
  return { ...deal, supplier };
}

/** Menu → (a list filter when the task is not on the first one) → the task's row, found by its Deal reference. */
const openTask = async (c: Counter, page: Page, menuName: string, reference: string, filter?: RegExp) => {
  await c.click(menu(page, menuName), `menu ${menuName}`);
  if (filter) await c.click(page.getByRole('main').getByRole('link', { name: filter }).first(), 'list filter');
  // Purchase and Flight lists are tables; the Visa list is a list of cards.
  const rows = page.getByRole('main').getByRole('row').or(page.getByRole('main').getByRole('listitem'));
  await c.click(rows.filter({ hasText: reference }).getByRole('link').first(), `open the task of ${reference}`);
};
const workTab = (page: Page) => page.getByRole('navigation', { name: 'Task sections' }).getByRole('link', { name: 'Work', exact: true });

test('R3 Purchase takes a hotel task and records the confirmation', async ({ browser }) => {
  const { dealId, supplier, reference } = await hotelTaskReady(3);
  const page = await signedIn(browser, 'purchase');
  const c = await fromHome(page, 'Purchase takes a hotel task and records the confirmation', 'R3');
  await openTask(c, page, 'Purchase tasks', reference);
  await c.click(page.getByRole('button', { name: 'Take this task' }), 'Take this task');
  await c.click(workTab(page), 'Task tab Work');
  const add = page.getByRole('form', { name: 'Add a rate' });
  // Issues batch 2 (PU2, items 13 and 14): type in "Supplier or hotel" and pick; one amount for the stay.
  await c.fill(add.getByLabel('Supplier or hotel', { exact: true }), supplier, 'Supplier or hotel');
  await c.click(add.getByRole('option', { name: new RegExp(`^${supplier}, `) }).first(), 'pick the supplier');
  const lump = add.getByRole('button', { name: 'The hotel gave one amount', exact: true });
  if (await lump.count()) await c.click(lump, 'The hotel gave one amount');
  await c.fill(add.getByLabel('Amount for the whole stay (₹)'), '30000', 'Amount for the whole stay');
  await c.click(add.getByRole('button', { name: 'Add rate' }), 'Add rate');
  await c.click(page.getByRole('button', { name: 'Use as final rate' }).first(), 'Use as final rate');
  await c.click(page.getByRole('button', { name: 'Send booking request' }).first(), 'Send booking request');
  const mail = page.getByRole('dialog', { name: 'Send the booking request' });
  await c.click(mail.getByRole('button', { name: 'Mark as sent' }), 'Mark as sent');
  await c.click(mail.getByRole('button', { name: 'Close' }).first(), 'Close');
  // Declutter DC4 (package_single_approval On): the package approval in the fixture (approvedDeal) already gave
  // this hotel its go-ahead, so there is no separate go-ahead step and no go-ahead request.
  expect(await q(`select 1 from public.purchase_go_ahead_requests g join public.fulfilment_tasks t on t.id = g.task_id where t.deal_id = $1`,
    [dealId])).toEqual([]);
  const upload = page.getByRole('form', { name: 'Upload a Purchase file' });
  await c.select(upload.getByLabel('What is this file?'), 'supplier_confirmation', 'What is this file?');
  await c.upload(upload.getByLabel('File', { exact: true }), PDF, 'File');
  await c.click(upload.getByRole('button', { name: 'Upload file' }), 'Upload file');
  await c.click(page.getByRole('button', { name: 'Record supplier confirmation' }).first(), 'Record supplier confirmation');
  const confirm = page.getByRole('dialog');
  await c.fill(confirm.getByLabel('Supplier confirmation reference'), `SYN-CONF-${stamp}`, 'Supplier confirmation reference');
  await c.click(confirm.getByRole('button', { name: 'Record supplier confirmation' }), 'Record supplier confirmation (confirm)');
  await expect(page.getByRole('main')).toContainText(/confirmed/i);
  finish(c);
});

test('R3 Purchase records a payment made', async ({ browser }) => {
  // Declutter DC3 (payments_tracking On): supplier payment requests are gone; Purchase records a payment already
  // made on the task (tracked only; the CRM sends no money). The old request rules: tests/db/supplier-money.test.ts.
  const { dealId, reference } = await approvedDeal('R0CCPAY', 4);
  const { taskId } = await supplierConfirmedHotel(dealId, '300000');
  const page = await signedIn(browser, 'purchase');
  const c = await fromHome(page, 'Purchase records a payment made', 'R3');
  await openTask(c, page, 'Purchase tasks', reference, /^My tasks/);
  await c.click(workTab(page), 'Task tab Work');
  await expect(page.getByRole('button', { name: /^Request (advance )?payment$/ })).toHaveCount(0);
  await c.click(page.getByRole('button', { name: 'Record a payment made' }).first(), 'Record a payment made');
  const drawer = page.getByRole('dialog', { name: 'Record a payment made' });
  await c.fill(drawer.getByLabel('Amount (₹)'), '1000', 'Amount');
  await c.fill(drawer.getByLabel('Paid on'), istToday(), 'Paid on');
  await c.select(drawer.getByLabel('How it was paid'), { label: 'Bank transfer' }, 'How it was paid');
  await c.fill(drawer.getByLabel('Reference'), `SYNPM${stamp}`, 'Reference');
  await c.click(drawer.getByRole('button', { name: 'Save payment' }), 'Save payment');
  await expect(drawer.getByRole('status')).toContainText('Payment recorded.');
  finish(c);
  expect(await q<{ amount: string; by: string }>(`select amount_paise::text as amount, recorded_by as by from public.supplier_payments_made
    where task_id = $1 and voided_at is null`, [taskId])).toEqual([{ amount: '100000', by: USERS.purchase.id }]);
});

test('R3 Flight attaches e-tickets', async ({ browser }) => {
  const { dealId, reference } = await approvedDeal('R0CCFLT', 5, [['flight', FLIGHT]]);
  await ticketBatch(dealId, 5);
  const page = await signedIn(browser, 'flight');
  const c = await fromHome(page, 'Flight attaches e-tickets', 'R3');
  await openTask(c, page, 'Flight tasks', reference, /^My tasks/);
  await c.click(workTab(page), 'Task tab Work');
  await c.upload(page.getByLabel('Attach e-tickets'), PDF, 'Attach e-tickets');
  await c.click(page.getByRole('button', { name: 'Attach selected files' }), 'Attach selected files');
  finish(c);
});

test('R3 Visa marks one passenger applied', async ({ browser }) => {
  const { dealId, reference } = await approvedDeal('R0CCVISA', 6, [['visa', VISA]]);
  // The desk has the task and passenger 1 is ready to apply: appointment today and every document received (not counted).
  const [task] = await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'visa' limit 1`, [dealId]);
  await asUser(USERS.visa.id, 'select public.visa_task_claim($1) as r', [task!.id]);
  const ws = await asUser<{ applicants: Array<{ applicationId: string; rowVersion: number; documents: Array<{ documentId: string }> }> }>(USERS.visa.id,
    'select public.visa_workspace($1) as r', [task!.id]);
  const first = ws.applicants[0]!;
  await asUser(USERS.visa.id, 'select public.visa_application_set_row($1, $2, $3::jsonb, $4) as r', [first.applicationId, first.rowVersion,
    JSON.stringify({ appointmentDate: istToday(), documents: first.documents.map((x) => ({ documentId: x.documentId, received: true })) }), randomUUID()]);
  const page = await signedIn(browser, 'visa');
  const c = await fromHome(page, 'Visa marks one passenger applied', 'R3');
  await openTask(c, page, 'Visa and passport tasks', reference, /^My tasks/);
  await c.click(workTab(page), 'Task tab Work');
  await c.click(page.getByRole('button', { name: /^Mark as applied for / }).first(), 'Mark as applied');
  const dialog = page.getByRole('dialog', { name: 'Mark as applied' });
  await c.fill(dialog.getByLabel('Reference number'), `SYN-VISA-${stamp}`, 'Reference number');
  await c.fill(dialog.getByLabel('Government fee'), '6000', 'Government fee');
  await c.upload(dialog.getByLabel('Fee receipt'), PDF, 'Fee receipt');
  await c.click(dialog.getByRole('button', { name: 'Save as applied' }), 'Save as applied');
  finish(c);
});

test('R3 Manager approves a cost above budget', async ({ browser }) => {
  const { dealId } = await approvedDeal('R0CCMGR', 7);
  // Purchase proposes a cost above the approved budget (99,99,999.99 rupees in the booking helper).
  const [task] = await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'purchase' limit 1`, [dealId]);
  const { supplierId } = await asUser<{ supplierId: string }>(USERS.purchase.id, 'select public.supplier_create($1, $2::jsonb) as r', [await entityId(),
    JSON.stringify({ name: `R0 Over Budget Stays ${stamp}`, serviceTypes: ['hotel'], city: 'Synthetic City', contactName: null, contactPhone: null,
      contactEmail: 'desk@example.test', paymentTerms: null, supplierKind: 'direct' })]);
  await asUser(USERS.purchase.id, 'select public.purchase_task_claim($1) as r', [task!.id]);
  const over = '199999999';
  const { quoteId } = await asUser<{ quoteId: string }>(USERS.purchase.id, 'select public.purchase_quote_add($1, $2, $3::jsonb) as r', [task!.id, randomUUID(),
    JSON.stringify({ supplierId, hotelName: HOTEL.hotelName, roomType: null, mealPlan: null, quotedCostPaise: over, holdUntil: null, cancellationTerms: null })]);
  await asUser(USERS.purchase.id, 'select public.purchase_cost_propose($1, $2, $3, $4::bigint, $5::date, $6, $7) as r', [task!.id, quoteId, 0, over, null, null,
    randomUUID()]);
  const page = await signedIn(browser, 'manager');
  const c = await fromHome(page, 'Manager approves a cost above budget', 'R3');
  await c.click(menu(page, 'Approvals'), 'menu Approvals');
  await c.click(page.getByRole('button', { name: /^Approve this cost above budget/ }).first(), 'Approve this cost above budget');
  finish(c);
});

// ---------------------------------------------------------------- R4 Accounts

test('R4 Accounts verifies a receipt', async ({ browser }) => {
  const { dealId, reference } = await approvedDeal('R0CCVER', 8);
  const del = (await q<{ id: string }>(`select id from public.branches where code = 'DEL' limit 1`))[0]!.id;
  // A receipt left unchecked (for example after its proof upload failed): Accounts B records it with the old record
  // step and adds its proof; Accounts A checks it. Declutter DC4: such receipts are listed under Customer payments,
  // "Receipts left unchecked", with a Verify link to the Deal's Receipts tab.
  // Declutter R1-02 (owner decision 4 Dec 2026): with receipt_one_person On a cash receipt recorded this way can no
  // longer be checked (it has no proof), so the unchecked receipt is a cheque with its image; checking a cheque
  // leaves it waiting for the bank (pending_clearance). The clicks are the same.
  const rec = await asUser<{ id: string }>(USERS.accB.id, 'select public.receipt_record($1, $2::jsonb, $3) as r', [dealId, JSON.stringify({
    mode: 'cheque', amountPaise: '200000', receivedOn: istToday(), branchId: del, payerName: 'Synthetic R0 Payer',
    payerPan: `RZCCV${String(stamp % 10000).padStart(4, '0')}Q`, chequeNumber: String(stamp % 1000000).padStart(6, '0'),
    micrCode: '110002003', chequeDate: istToday(), accountPayee: true }), randomUUID()]);
  const image = await asUser<{ id: string; objectPath: string }>(USERS.accB.id, 'select public.finance_evidence_begin($1, $2, $3, $4, $5, $6, $7, $8) as r',
    ['receipt', rec.id, 'cheque_image', 'cheque-image.pdf', 'application/pdf', 2048, sha(), randomUUID()]);
  await putObject('finance-evidence', image.objectPath);
  await asUser(USERS.accB.id, 'select public.finance_evidence_finish($1, true) as r', [image.id]);
  const page = await signedIn(browser, 'accA');
  const c = await fromHome(page, 'Accounts verifies a receipt', 'R4');
  await c.click(menu(page, 'Customer payments'), 'menu Customer payments');
  const unchecked = page.getByRole('list', { name: 'Deals with receipts left unchecked' });
  await c.click(unchecked.getByRole('link', { name: `Verify the receipts of ${reference}` }), `Verify the receipts of ${reference}`);
  await expect(page).toHaveURL(/tab=receipts/);
  await c.click(page.getByRole('button', { name: 'Verify receipt' }).first(), 'Verify receipt');
  await expect.poll(async () => (await q<{ status: string; verified_by: string | null }>(
    'select status, verified_by from public.customer_receipts where deal_id = $1', [dealId])))
    .toEqual([{ status: 'pending_clearance', verified_by: USERS.accA.id }]);
  finish(c);
});

test('R4 Accounts records a receipt for a known Deal', async ({ browser }) => {
  const { dealId, reference } = await approvedDeal('R0CCREC', 9);
  const page = await signedIn(browser, 'accA');
  const c = await fromHome(page, 'Accounts records a receipt for a known Deal', 'R4');
  await c.click(menu(page, 'Packages to approve'), 'menu Packages to approve');
  // R4: one search on Packages to approve, the exact-reference lookup; its result offers "Open <reference>".
  const main = page.getByRole('main');
  await c.fill(main.getByRole('searchbox', { name: 'Find a deal by its reference' }), reference, 'Deal reference');
  await c.click(main.getByRole('button', { name: 'Search', exact: true }), 'Search');
  await c.click(main.locator('[data-slot="accounts-lookup"]').getByRole('link', { name: `Open ${reference}` }), `open ${reference}`);
  // DC4: "Record receipt" sits at the top of every tab and opens the drawer; it records and checks in one step
  // (receipt_one_person On). Cash needs proof too (owner decision 4 Dec 2026): a proof file or a payment reference;
  // the journey types the reference, one typed field more than before that decision.
  await c.click(page.getByRole('button', { name: 'Record receipt', exact: true }), 'Record receipt');
  const form = page.getByRole('dialog', { name: 'Record receipt' }).getByRole('form', { name: 'Record receipt' });
  await c.click(form.getByRole('radio', { name: 'Cash' }), 'Cash');
  await c.fill(form.getByLabel('Amount received (₹)'), '1500', 'Amount received');
  await c.fill(form.getByLabel('Date received'), istToday(), 'Date received');
  await c.select(form.getByLabel('Collecting branch'), { label: 'Delhi' }, 'Collecting branch');
  await c.fill(form.getByLabel('Payer name'), 'Synthetic R0 Payer', 'Payer name');
  await c.fill(form.getByLabel('Payer PAN'), `RZCCR${String(stamp % 10000).padStart(4, '0')}Q`, 'Payer PAN');
  await c.select(form.getByLabel('Who collected the cash'), { label: USERS.accA.name }, 'Who collected the cash');
  await c.fill(form.getByRole('group', { name: 'Proof of payment' }).getByLabel('Payment reference', { exact: true }),
    `RZCASH${String(stamp % 100000000).padStart(8, '0')}`, 'Payment reference');
  await c.click(form.getByRole('button', { name: 'Record receipt' }), 'Record receipt (submit)');
  await expect.poll(async () => q<{ status: string; recorded_by: string; verified_by: string | null }>(
    'select status, recorded_by, verified_by from public.customer_receipts where deal_id = $1', [dealId]))
    .toEqual([{ status: 'verified', recorded_by: USERS.accA.id, verified_by: USERS.accA.id }]);
  finish(c);
});

test('R4 Accounts reaches Bills from the menu (issues batch 6; not counted)', async ({ browser }) => {
  // Declutter (contract section 2, `customer_documents`) closed Accounts › Customer documents in release 1; issues
  // batch 6 (contract section 9) reopens the address as Accounts › Bills. The bill switches stay Off, so the release
  // journey is not counted here. Old rules: the customer document suites in tests/db.
  const page = await signedIn(browser, 'accA');
  current = page;
  await page.goto('/app');
  await expect(menu(page, 'Packages to approve')).toBeVisible();
  await expect(menu(page, 'Customer documents')).toHaveCount(0);
  await expect(menu(page, 'Bills')).toHaveAttribute('href', '/app/accounts/documents');
  await page.goto('/app/accounts/documents');
  await expect(page.getByText('Page not found', { exact: true })).toHaveCount(0);
  await expect(page).not.toHaveURL(/\/sign-in/);
});

test('R4 Accounts makes the Tally file: Tally is closed (declutter; not counted)', async ({ browser }) => {
  // Declutter (contract section 2, `tally`): Accounts › Tally and the mapping are closed. Old rules:
  // tests/db/acc2d-tally-notices.test.ts and the Tally suites.
  const page = await signedIn(browser, 'accA');
  current = page;
  await page.goto('/app');
  await expect(menu(page, 'Packages to approve')).toBeVisible();
  await expectClosed(page, ['/app/accounts/tally', '/app/admin/accounts/tally-mapping'], ['Tally']);
});
