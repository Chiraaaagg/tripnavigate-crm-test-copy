import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type Browser, type Page, expect, test } from '@playwright/test';
import { Counter, record } from './click-count-harness';
import {
  FLIGHT, HOTEL, USERS, VISA, type UserKey, approvedDeal, asUser, configured, entityId, istToday, prepareUsers, q, restoreSwitches3, saveSwitches3,
  session, stamp, switchesOn3,
} from './acc3-real-support';

/**
 * Issues batch 5 (QU5, contract-batch5-queues.md 9 and 10; plan Batch 5
 * "Tests"): one real journey per role, from Home right after sign-in to the
 * waiting work, on the disposable local stack served by the production build.
 * Each journey records its clicks with the click-count harness (the "after"
 * numbers of the redesign plan section 3) in test-results/qu5-click-counts.jsonl
 * and as a table row in the output.
 *
 *   - Purchase: Home "New Purchase tasks" opens New tasks with the task;
 *     after taking it, Home "My Purchase tasks" opens My tasks with it.
 *   - Flight: Home "New Flight tasks" opens New tasks with the Deal.
 *   - Visa: Home "New Visa and passport tasks" opens New tasks with the task.
 *   - Manager: Approvals, search the Deal reference, approve the cost above
 *     budget, then Decided shows it as Approved.
 *   - Accounts: Packages to approve finds the Deal by part of its reference;
 *     Customer payments finds its reported payment the same way.
 *   - Sales: marks the Deal's Google review as received, then undoes it.
 *   - Notices: Home "Notices" opens the page; Mark all read drops the count.
 *
 * Set-up steps (users, Deals, approved bookings, a cost above budget, a
 * reported payment) are SYNTHETIC FIXTURE STEPS through the database commands
 * the screens call and are not counted. The switches the journeys need
 * (notices and the Phase 2/3 set) are saved first, turned On through the
 * audited setters and restored afterwards. Synthetic data only.
 */

test.skip(!configured, 'needs the real local stack (TEST_DATABASE_URL, Supabase URL and keys)');
test.setTimeout(10 * 60_000);
test.use({ actionTimeout: 30_000, viewport: { width: 1280, height: 860 } });

const RESULTS = join(import.meta.dirname, '..', '..', 'test-results', 'qu5-click-counts.jsonl');
const SLICE = 'QU5';

let secrets: Record<UserKey, string>;

test.beforeAll(async () => {
  await saveSwitches3();
  secrets = await prepareUsers();
  await switchesOn3();
});
test.afterAll(async () => {
  await restoreSwitches3();
});

let current: Page | undefined;
test.afterEach(async ({}, info) => {
  // On a failure, print what the person's page showed (the default page fixture is not the journey's page).
  if (info.status !== info.expectedStatus && current) {
    console.log(`--- ${info.title}: ${current.url()}\n${await current.locator('main').ariaSnapshot().catch(() => '(no main)')}`);
  }
  current = undefined;
});

async function signedIn(browser: Browser, who: UserKey): Promise<Page> {
  return (await session(browser, who, secrets)).page;
}

/** Opens Home and starts counting there. */
async function fromHome(page: Page, journey: string): Promise<Counter> {
  current = page;
  await page.goto('/app');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const c = new Counter(page, journey, SLICE);
  c.start();
  return c;
}

const escapeRe = (text: string) => text.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
// A menu link's accessible name may end with its count (", 3 waiting"); match the label up to that.
// A menu link with a count is named "Approvals , 2 waiting" in Chromium (the label and the count are separate flex items).
const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: new RegExp('^' + escapeRe(name) + '\\s*(,|$)') });
const needs = (page: Page) => page.getByRole('region', { name: 'What needs you', exact: true });
/** A Home row's button: "Open 2 tasks: New Purchase tasks" (the row label is in the name after the colon). */
const homeRow = (page: Page, label: string) => needs(page).getByRole('link', { name: new RegExp(`:\\s*${escapeRe(label)}$`) });
const finish = (c: Counter) => console.log(record(RESULTS, c.counts));
const rowsWith = (page: Page, reference: string) =>
  page.getByRole('main').getByRole('row').or(page.getByRole('main').getByRole('listitem')).filter({ hasText: reference });

async function purchaseTaskOf(dealId: string): Promise<string> {
  const [task] = await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'purchase' order by created_at limit 1`, [dealId]);
  return task!.id;
}

// ---------------------------------------------------------------- Purchase

test('QU5 Purchase: Home "New Purchase tasks" opens New tasks with the task', async ({ browser }) => {
  const { reference } = await approvedDeal('QU5PNEW', 51);
  const page = await signedIn(browser, 'purchase');
  const c = await fromHome(page, 'Purchase opens a new task from Home');
  await c.click(homeRow(page, 'New Purchase tasks'), 'Home row New Purchase tasks');
  await expect(page).toHaveURL(/\/app\/purchase\?show=not_taken$/);
  const tabs = page.getByRole('navigation', { name: 'Purchase task filters' });
  await expect(tabs.getByRole('link', { name: /^New tasks/ })).toHaveAttribute('aria-current', 'page');
  await expect(tabs.getByRole('link')).toHaveText([/^New tasks/, /^My tasks/, /^Completed/, /^All/]);
  await expect(rowsWith(page, reference).first()).toBeVisible();
  finish(c);
});

test('QU5 Purchase: after taking it, Home "My Purchase tasks" opens My tasks with the task', async ({ browser }) => {
  const { dealId, reference } = await approvedDeal('QU5PMINE', 52);
  await asUser(USERS.purchase.id, 'select public.purchase_task_claim($1) as r', [await purchaseTaskOf(dealId)]);
  const page = await signedIn(browser, 'purchase');
  const c = await fromHome(page, 'Purchase opens its own task from Home');
  await c.click(homeRow(page, 'My Purchase tasks'), 'Home row My Purchase tasks');
  await expect(page).toHaveURL(/\/app\/purchase\?show=mine$/);
  await expect(page.getByRole('navigation', { name: 'Purchase task filters' }).getByRole('link', { name: /^My tasks/ })).toHaveAttribute('aria-current', 'page');
  await expect(rowsWith(page, reference).first()).toBeVisible();
  finish(c);
});

// ---------------------------------------------------------------- Flight and Visa

test('QU5 Flight: Home "New Flight tasks" opens New tasks with the Deal', async ({ browser }) => {
  const { reference } = await approvedDeal('QU5FNEW', 53, [['flight', FLIGHT]]);
  const page = await signedIn(browser, 'flight');
  const c = await fromHome(page, 'Flight opens a new task from Home');
  await c.click(homeRow(page, 'New Flight tasks'), 'Home row New Flight tasks');
  await expect(page).toHaveURL(/\/app\/flight\?show=not_taken$/);
  const tabs = page.getByRole('navigation', { name: 'Flight task filters' });
  await expect(tabs.getByRole('link')).toHaveText([/^New tasks/, /^My tasks/, /^Completed/, /^All/]);
  await expect(rowsWith(page, reference).first()).toBeVisible();
  finish(c);
});

test('QU5 Visa: Home "New Visa and passport tasks" opens New tasks with the task', async ({ browser }) => {
  const { reference } = await approvedDeal('QU5VNEW', 54, [['visa', VISA]]);
  const page = await signedIn(browser, 'visa');
  const c = await fromHome(page, 'Visa opens a new task from Home');
  await c.click(homeRow(page, 'New Visa and passport tasks'), 'Home row New Visa and passport tasks');
  await expect(page).toHaveURL(/\/app\/visa\?show=not_taken$/);
  const tabs = page.getByRole('navigation', { name: 'Visa and passport task filters' });
  await expect(tabs.getByRole('link')).toHaveText([/^New tasks/, /^My tasks/, /^Completed/, /^All/]);
  await expect(rowsWith(page, reference).first()).toBeVisible();
  finish(c);
});

// ---------------------------------------------------------------- Manager

test('QU5 Manager: search the Deal, approve the cost above budget, then Decided shows it as Approved', async ({ browser }) => {
  const { dealId, reference } = await approvedDeal('QU5MGR', 55);
  // Purchase proposes a cost above the approved budget (as the R3 click-count journey does).
  const task = await purchaseTaskOf(dealId);
  const { supplierId } = await asUser<{ supplierId: string }>(USERS.purchase.id, 'select public.supplier_create($1, $2::jsonb) as r', [await entityId(),
    JSON.stringify({ name: `QU5 Over Budget Stays ${stamp}`, serviceTypes: ['hotel'], city: 'Synthetic City', contactName: null, contactPhone: null,
      contactEmail: 'desk@example.test', paymentTerms: null, supplierKind: 'direct' })]);
  await asUser(USERS.purchase.id, 'select public.purchase_task_claim($1) as r', [task]);
  const over = '199999999';
  const { quoteId } = await asUser<{ quoteId: string }>(USERS.purchase.id, 'select public.purchase_quote_add($1, $2, $3::jsonb) as r', [task, randomUUID(),
    JSON.stringify({ supplierId, hotelName: HOTEL.hotelName, roomType: null, mealPlan: null, quotedCostPaise: over, holdUntil: null, cancellationTerms: null })]);
  await asUser(USERS.purchase.id, 'select public.purchase_cost_propose($1, $2, $3, $4::bigint, $5::date, $6, $7) as r', [task, quoteId, 0, over, null, null,
    randomUUID()]);

  const page = await signedIn(browser, 'manager');
  const c = await fromHome(page, 'Manager approves a cost found by search, then checks Decided');
  await c.click(menu(page, 'Approvals'), 'menu Approvals');
  const search = page.getByRole('search', { name: 'Search by Deal reference' });
  await c.fill(search.getByRole('searchbox', { name: 'Search by Deal reference' }), reference, 'Deal reference');
  await c.click(search.getByRole('button', { name: 'Search' }), 'Search');
  await expect(page).toHaveURL(new RegExp(`q=${escapeRe(encodeURIComponent(reference))}`));
  const row = rowsWith(page, reference).first();
  await expect(row.locator('[data-slot="waiting-on"]')).toHaveText('Waiting on: you');
  await c.click(row.getByRole('button', { name: /^Approve this cost above budget/ }), 'Approve this cost above budget');
  await expect(rowsWith(page, reference).getByRole('button', { name: /^Approve/ })).toHaveCount(0);
  await c.click(page.getByRole('navigation', { name: 'Approvals views' }).getByRole('link', { name: 'Decided' }), 'tab Decided');
  await expect(page).toHaveURL(/view=decided/);
  const decided = page.getByRole('main').getByRole('table').getByRole('row').filter({ hasText: reference });
  await expect(decided).toHaveCount(1);
  await expect(decided).toContainText('Cost above budget');
  await expect(decided).toContainText('Approved');
  finish(c);
});

// ---------------------------------------------------------------- Accounts

test('QU5 Accounts: Packages to approve and Customer payments both find the Deal by part of its reference', async ({ browser }) => {
  const { dealId, reference } = await approvedDeal('QU5ACC', 56);
  await asUser(USERS.sales.id, 'select public.payment_claim_report($1, $2::jsonb, $3) as r', [dealId, JSON.stringify({ mode: 'cash', amountPaise: '100000',
    paidOn: istToday(), payerName: 'Synthetic QU5 Payer' }), randomUUID()]);
  const part = reference.slice(reference.indexOf('-') + 1); // the stamp and slot, not the prefix

  const page = await signedIn(browser, 'accA');
  const c = await fromHome(page, 'Accounts finds a Deal and its payment by part of the reference');
  await c.click(menu(page, 'Packages to approve'), 'menu Packages to approve');
  await c.fill(page.getByRole('searchbox', { name: 'Find a deal by its reference' }), part, 'part of the Deal reference');
  await c.click(page.getByRole('main').getByRole('button', { name: 'Search', exact: true }).first(), 'Search');
  const lookup = page.locator('main [data-slot="accounts-lookup"]');
  await expect(lookup.getByRole('link', { name: `Open ${reference}` })).toHaveAttribute('href', `/app/accounts/deals/${dealId}`);

  await c.click(menu(page, 'Customer payments'), 'menu Customer payments');
  const form = page.getByRole('search', { name: 'Find a payment by Deal reference' });
  await c.fill(form.getByRole('searchbox', { name: 'Find a payment by Deal reference' }), part, 'part of the Deal reference');
  await c.click(form.getByRole('button', { name: 'Search' }), 'Search');
  await expect(page).toHaveURL(/ref=/);
  const table = page.getByRole('main').getByRole('table');
  await expect(table.getByRole('row').filter({ hasText: reference })).toHaveCount(1);
  await expect(table.getByRole('row').filter({ hasText: reference }).locator('td[data-label="Waiting on"]')).toHaveText('Accounts');
  finish(c);
});

// ---------------------------------------------------------------- Sales

test('QU5 Sales: marks the Google review as received, then undoes it', async ({ browser }) => {
  const { dealId, reference } = await approvedDeal('QU5REV', 57);
  const page = await signedIn(browser, 'sales');
  const c = await fromHome(page, 'Sales marks the Google review, then undoes it');
  await c.click(menu(page, 'Deals'), 'menu Deals');
  await c.fill(page.getByRole('searchbox', { name: 'Search deals' }), reference, 'Deal reference');
  await c.click(page.getByRole('button', { name: 'Search', exact: true }), 'Search');
  await c.click(page.getByRole('link', { name: new RegExp(escapeRe(reference)) }).first(), `open Deal ${reference}`);
  await expect(page).toHaveURL(new RegExp(`/app/deals/${dealId}`));
  // A Deal with services opens on Services and tasks; the Google review line is on Overview (contract 4.7, 5.6).
  await c.click(page.getByRole('navigation', { name: 'Deal sections' }).getByRole('link', { name: 'Overview', exact: true }), 'tab Overview');
  await expect(page).toHaveURL(/tab=overview/);
  const review = page.locator('[data-slot="overview-google-review"]');
  await expect(review).toContainText('Not received yet');
  await c.click(review.getByRole('button', { name: 'Mark as received' }), 'Mark as received');
  const dialog = page.getByRole('dialog', { name: 'Mark the Google review as received' });
  await c.click(dialog.getByRole('button', { name: 'Mark as received' }), 'Mark as received (confirm)');
  await expect(review.getByRole('status')).toHaveText('Google review marked as received.');
  await expect(review).toContainText('Received on');
  await c.click(review.getByRole('button', { name: 'Undo' }), 'Undo');
  await c.click(page.getByRole('alertdialog').getByRole('button', { name: 'Undo the mark' }), 'Undo the mark');
  await expect(review).toContainText('Not received yet');
  finish(c);
  const audit = await q<{ action: string }>(`select action from public.audit_events where target_id = $1 and action like 'deals.google_review_%' order by occurred_at, id`,
    [dealId]);
  expect(audit.map((a) => a.action)).toEqual(['deals.google_review_marked', 'deals.google_review_undone']);
});

// ---------------------------------------------------------------- Notices

test('QU5 Notices: Home "Notices" opens the page; Mark all read drops the unread count', async ({ browser }) => {
  // A new Deal gives Purchase fresh task notices (notices are On for this run).
  await approvedDeal('QU5NOTE', 58);
  const unread = async () => (await asUser<{ unreadCount: number }>(USERS.purchase.id, 'select public.notice_unread_count() as r')).unreadCount;
  await expect.poll(unread, { message: 'Purchase has unread notices' }).toBeGreaterThan(0);
  const before = await unread();

  const page = await signedIn(browser, 'purchase');
  const c = await fromHome(page, 'Purchase opens Notices from Home and marks them read');
  await expect(needs(page).locator('tbody tr').last()).toContainText('Notices');
  await c.click(homeRow(page, 'Notices'), 'Home row Notices');
  await expect(page).toHaveURL(/\/app\/notices$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notices');
  await c.click(page.getByRole('main').getByRole('button', { name: 'Mark all read' }), 'Mark all read');
  await expect(page.getByRole('main').getByRole('status').filter({ hasText: /marked read/ })).toBeVisible();
  finish(c);
  await expect.poll(unread, { message: 'the unread count drops' }).toBeLessThan(before);
});
