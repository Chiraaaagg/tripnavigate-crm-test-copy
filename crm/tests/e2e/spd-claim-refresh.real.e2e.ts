import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { dataApiCalls, requestedFile, requestSummary, sleep, watchRequests } from './booking-reliability-support';
import {
  approveBooking, asUser, bookingWithTrip, configured, dayFromToday, FLIGHT, freshDeal, HOTEL, prepareUsers, q, restoreSwitches3, ROUTES, saveSwitches3, session, stamp,
  switchesOn3, type UserKey, USERS, VISA,
} from './acc3-real-support';

/**
 * Speed work of 1 January 2027, part F: a claim refreshes with refresh() from
 * next/cache instead of revalidatePath(). This journey proves on the real
 * local stack (production build) that nobody is left with an old list: after
 * a claim the queue, Home and the Deal page show the new state without a
 * manual reload, both on a fresh visit and on the browser's Back button to
 * pages opened BEFORE the claim.
 *
 * The Deal page is the strictest check: a Purchase person may open a Deal
 * only once they hold one of its tasks, so the page visited before the claim
 * is "not found" and the same address must open after it.
 *
 * It also proves what the change saves: a claim that stays on its page sends
 * one action and no prefetch of the menu links, and a Take in the queue opens
 * the task in the action's own answer, with no second page request. Database
 * calls per claim are written to the test report, not asserted.
 *
 * A Take that a colleague beat shows its refusal in the row, which stays; a
 * second press is refused the same way. A fast double click is one action.
 * After a Take, focus is where opening the same page by its link puts it.
 *
 * Synthetic data only. Runs when targeted.yml names this file (JOURNEY_FILES);
 * ci.yml skips it.
 */

const FILE = 'spd-claim-refresh.real.e2e.ts';
const requested = requestedFile(FILE);
const FUNCTIONS = ['my_session_status', 'my_work_counts', 'purchase_task_claim', 'purchase_task_list', 'purchase_task_get', 'purchase_workspace', 'flight_group_claim', 'visa_task_claim'] as const;
const NOT_TAKEN = (ref: string) => `/app/purchase?show=not_taken&q=${ref}`;
const MINE = (ref: string) => `/app/purchase?show=mine&q=${ref}`;

test.describe.configure({ mode: 'serial' });
test.use({ trace: 'retain-on-failure', screenshot: 'on', video: 'off', actionTimeout: 20_000, navigationTimeout: 45_000 });

/** A move inside the app (no document load), like a click on a link. */
async function go(page: Page, href: string) {
  await page.evaluate((to) => (window as unknown as { next: { router: { push: (href: string) => void } } }).next.router.push(to), href);
  await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe(href);
}

/** Marks this document. A full page load would lose the mark, so it proves that nothing was reloaded. */
const mark = (page: Page) => page.evaluate(() => void ((window as unknown as { __spd?: boolean }).__spd = true));
const marked = (page: Page) => page.evaluate(() => (window as unknown as { __spd?: boolean }).__spd === true);

/** Where the keyboard is: the tag and id of the focused element, and whether it is still part of the page. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    return { tag: el?.tagName ?? null, id: el?.id ?? null, connected: el?.isConnected ?? false };
  });

const claims = async (targetIds: string[]) =>
  (await q<{ n: number }>(`select count(*)::int as n from public.audit_events where action = 'fulfilment.task_claimed' and target_id = any($1::uuid[])`, [targetIds]))[0]!.n;

/** The number beside a row of Home's "What needs you" list; 0 when the row has moved to "nothing waiting". */
async function homeCount(page: Page, label: string): Promise<number> {
  const row = page.getByRole('table', { name: 'Waiting work counts' }).getByRole('row').filter({ hasText: label });
  if ((await row.count()) === 0) return 0;
  return Number(((await row.first().getByRole('cell').nth(1).innerText()).match(/\d[\d,]*/)?.[0] ?? '0').replace(/,/g, ''));
}

const queueRow = (page: Page, taskId: string) => page.locator('main tr').filter({ has: page.locator(`a[href="/app/purchase/${taskId}"]`) });
const service = (page: Page, title: string) => page.getByRole('list', { name: 'Sold services' }).getByRole('listitem').filter({ hasText: title });

test.describe('a claim shows everywhere at once', () => {
  test.skip(!requested, 'Speed journey: runs when targeted.yml names this file (JOURNEY_FILES).');
  test.skip(requested && !configured, 'Real local Supabase stack not configured.');

  const ref = `SPDCACHE-${stamp}`;
  const hotelOne = `Synthetic Claim Hotel One ${stamp}`;
  const hotelTwo = `Synthetic Claim Hotel Two ${stamp}`;
  let secrets: Record<UserKey, string>;
  let dealId = '';
  const flightRefs = { taken: `SPDFLTA-${stamp}`, lost: `SPDFLTB-${stamp}` };
  const flightDeals = { taken: '', lost: '' };
  const visaRef = `SPDVISA-${stamp}`;
  let visaTask = '';
  let first = '';
  let second = '';

  test.beforeAll(async () => {
    if (!requested || !configured) return;
    await saveSwitches3();
    secrets = await prepareUsers();
    await switchesOn3();
    dealId = await freshDeal(ref);
    const stay = { ...HOTEL, checkIn: dayFromToday(10), checkOut: dayFromToday(16) };
    const booked = await bookingWithTrip(dealId, 10, 16, 71, {
      items: [['hotel', { ...stay, hotelName: hotelOne }], ['hotel', { ...stay, hotelName: hotelTwo }]],
    });
    await approveBooking(dealId, booked.versionId);
    const tasks = await q<{ id: string; item: string }>(
      `select id, service_item_id as item from public.fulfilment_tasks where deal_id = $1 and department = 'purchase'`, [dealId]);
    first = tasks.find((t) => t.item === booked.itemIds[0])!.id;
    second = tasks.find((t) => t.item === booked.itemIds[1])!.id;
    for (const [i, key] of (['taken', 'lost'] as const).entries()) {
      flightDeals[key] = await freshDeal(flightRefs[key]);
      const v = await bookingWithTrip(flightDeals[key], 10, 16, 72 + i, {
        items: [['flight', { ...FLIGHT, segments: [{ ...FLIGHT.segments[0], date: dayFromToday(10) }] }]],
      });
      await approveBooking(flightDeals[key], v.versionId);
    }
    const visaDeal = await freshDeal(visaRef);
    const v = await bookingWithTrip(visaDeal, 10, 16, 74, { items: [['visa', { ...VISA, travelDate: dayFromToday(10) }]] });
    await approveBooking(visaDeal, v.versionId);
    visaTask = (await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'visa'`, [visaDeal]))[0]!.id;
  });
  test.afterAll(async () => {
    if (requested && configured) await restoreSwitches3();
  });

  test('Take in the queue: Back and fresh visits to the queue, the Deal and Home show it', async ({ browser }, testInfo) => {
    test.setTimeout(6 * 60_000);
    const { ctx, page } = await session(browser, 'purchase', secrets);
    const main = page.locator('main');
    const seen = watchRequests(page);

    // Before the claim, in one document: Home, the Deal (not theirs yet), the queue.
    await page.goto('/app');
    await mark(page);
    await expect(main.getByRole('heading', { level: 1 })).toBeVisible();
    await expect.poll(() => homeCount(page, 'New Purchase tasks')).toBeGreaterThan(0);
    const before = { fresh: await homeCount(page, 'New Purchase tasks'), mine: await homeCount(page, 'My Purchase tasks') };
    await go(page, ROUTES.deal(dealId, 'services'));
    await expect(main.getByRole('heading').first()).toBeVisible();
    await expect(page.getByRole('list', { name: 'Sold services' }), 'the Deal is closed to Purchase before the claim').toHaveCount(0);
    await go(page, NOT_TAKEN(ref));
    await expect(queueRow(page, first)).toContainText('Not taken yet');
    await expect(queueRow(page, second)).toContainText('Not taken yet');
    await sleep(3_000);

    const from = seen.length;
    const callsBefore = await dataApiCalls(FUNCTIONS);
    await queueRow(page, first).getByRole('button', { name: /^Take/ }).click();
    await expect(page).toHaveURL(new RegExp(`/app/purchase/${first}\\?tab=work$`), { timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Take this task' }), 'the task page knows it is taken').toHaveCount(0);
    await sleep(4_000);
    const focusAfterTake = await focused(page);
    const callsAfter = await dataApiCalls(FUNCTIONS);
    const take = requestSummary(seen.slice(from));
    await testInfo.attach('take-from-queue.json', { contentType: 'application/json',
      body: JSON.stringify({ ...take, dataApiCalls: Object.fromEntries(FUNCTIONS.map((f) => [f, callsAfter[f]! - callsBefore[f]!])) }, null, 2) });
    expect(take.serverActionPosts, 'one click is one action').toBe(1);
    expect(take.pageGets, "the task page came in the action's own answer").toBe(0);

    // Back through pages opened before the claim: each is read again, none shows its old content.
    const back = async (label: string, path: string) => {
      const start = seen.length;
      await page.goBack();
      await expect.poll(() => new URL(page.url()).pathname, { message: label }).toBe(path);
      await expect.poll(() => seen.slice(start).some((r) => r.kind === 'rsc' && r.path === path), { message: `${label} is read again` }).toBe(true);
    };
    await back('the queue', '/app/purchase');
    await expect(queueRow(page, first), 'the taken task left "Not taken"').toHaveCount(0);
    await expect(queueRow(page, second)).toContainText('Not taken yet');
    await back('the Deal', `/app/deals/${dealId}`);
    await expect(service(page, hotelOne), 'the Deal opened by the claim').toContainText('You');
    await expect(service(page, hotelTwo)).toContainText('not taken yet');
    await back('Home', '/app');
    await expect.poll(() => homeCount(page, 'New Purchase tasks')).toBe(before.fresh - 1);
    await expect.poll(() => homeCount(page, 'My Purchase tasks')).toBe(before.mine + 1);

    // A fresh visit to the other tab of the queue.
    await go(page, MINE(ref));
    await expect(queueRow(page, first)).toContainText('You');

    // Focus after the Take is where a click on the task's own link puts it.
    await queueRow(page, first).locator(`a[href="/app/purchase/${first}"]`).first().click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/app/purchase/${first}`);
    await sleep(4_000);
    expect(focusAfterTake.connected).toBe(true);
    expect(focusAfterTake, 'focus as after opening the task by its link').toEqual(await focused(page));
    expect(await marked(page), 'no page was reloaded').toBe(true);
    await ctx.close();
  });

  test('Take this task on the task page: the page updates in place, the menu is not prefetched again', async ({ browser }, testInfo) => {
    test.setTimeout(6 * 60_000);
    const { ctx, page } = await session(browser, 'purchase', secrets);
    const main = page.locator('main');
    const seen = watchRequests(page);

    await page.goto('/app');
    await mark(page);
    await expect(main.getByRole('heading', { level: 1 })).toBeVisible();
    await expect.poll(() => homeCount(page, 'My Purchase tasks')).toBeGreaterThan(0);
    const before = { fresh: await homeCount(page, 'New Purchase tasks'), mine: await homeCount(page, 'My Purchase tasks') };
    await go(page, ROUTES.deal(dealId, 'services'));
    await expect(service(page, hotelTwo)).toContainText('not taken yet');
    await go(page, `/app/purchase/${second}?tab=work`);
    const button = page.getByRole('button', { name: 'Take this task' });
    await expect(button).toBeVisible();
    await sleep(3_000);
    const menu = new Set(await page.locator('nav[aria-label="Main"] a[href]').evaluateAll((links) => links.map((a) => new URL((a as HTMLAnchorElement).href).pathname)));
    expect(menu.size, 'the menu is on screen').toBeGreaterThan(0);
    expect(seen.some((r) => r.kind === 'prefetch' && menu.has(r.path)), 'menu links were prefetched once, so the check below can fail').toBe(true);

    const from = seen.length;
    const callsBefore = await dataApiCalls(FUNCTIONS);
    await button.click();
    await expect(button).toHaveCount(0, { timeout: 30_000 });
    await sleep(4_000);
    const callsAfter = await dataApiCalls(FUNCTIONS);
    const rows = seen.slice(from);
    const take = requestSummary(rows);
    await testInfo.attach('take-on-task-page.json', { contentType: 'application/json',
      body: JSON.stringify({ ...take, dataApiCalls: Object.fromEntries(FUNCTIONS.map((f) => [f, callsAfter[f]! - callsBefore[f]!])) }, null, 2) });
    expect(take.serverActionPosts, 'one click is one action').toBe(1);
    expect(take.pageGets, "the new state came in the action's own answer").toBe(0);
    expect(rows.filter((r) => r.kind === 'prefetch' && menu.has(r.path)).map((r) => r.path), 'no menu link is prefetched again').toEqual([]);

    await page.goBack();
    await expect(service(page, hotelTwo), 'Back to the Deal opened before the claim').toContainText('You');
    await page.goBack();
    await expect.poll(() => homeCount(page, 'New Purchase tasks')).toBe(before.fresh - 1);
    await expect.poll(() => homeCount(page, 'My Purchase tasks')).toBe(before.mine + 1);
    await go(page, MINE(ref));
    await expect(queueRow(page, second)).toContainText('You');
    expect(await marked(page), 'no page was reloaded').toBe(true);
    await ctx.close();
  });

  test('Flight Take: a double click is one action and one answer; a lost race shows its refusal in the row', async ({ browser }, testInfo) => {
    test.setTimeout(6 * 60_000);
    const { ctx, page } = await session(browser, 'flight', secrets);
    const seen = watchRequests(page);
    const flightRow = (dealId: string) => page.locator('main tr').filter({ has: page.locator(`a[href="/app/flight/deals/${dealId}"]`) });
    const list = (show: string, dealRef: string) => `/app/flight?show=${show}&q=${dealRef}`;

    await page.goto(list('not_taken', flightRefs.taken));
    await mark(page);
    await expect(flightRow(flightDeals.taken)).toContainText('Not taken yet');
    await sleep(3_000);
    const from = seen.length;
    const callsBefore = await dataApiCalls(FUNCTIONS);
    await flightRow(flightDeals.taken).getByRole('button', { name: /^Take/ }).dblclick();
    await expect(page).toHaveURL(new RegExp(`/app/flight/deals/${flightDeals.taken}\\?tab=work$`), { timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Take these flights' })).toHaveCount(0);
    await sleep(4_000);
    const callsAfter = await dataApiCalls(FUNCTIONS);
    const take = requestSummary(seen.slice(from));
    await testInfo.attach('flight-take-from-queue.json', { contentType: 'application/json',
      body: JSON.stringify({ ...take, dataApiCalls: Object.fromEntries(FUNCTIONS.map((f) => [f, callsAfter[f]! - callsBefore[f]!])) }, null, 2) });
    expect(take.serverActionPosts, 'a fast double click is one action').toBe(1);
    const flightTasks = (await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'flight'`, [flightDeals.taken])).map((t) => t.id);
    expect(await claims(flightTasks), 'taken once').toBe(1);
    expect(take.pageGets, "the flights page came in the action's own answer").toBe(0);
    await page.goBack();
    await expect.poll(() => new URL(page.url()).pathname).toBe('/app/flight');
    await expect(flightRow(flightDeals.taken), 'Back to the queue: the taken flights left "Not taken"').toHaveCount(0);

    await go(page, list('not_taken', flightRefs.lost));
    const lost = flightRow(flightDeals.lost);
    await expect(lost).toContainText('Not taken yet');
    await asUser(USERS.flight2.id, 'select public.flight_group_claim($1, $2) as r', [flightDeals.lost, randomUUID()]);
    const takeLost = lost.getByRole('button', { name: /^Take/ });
    for (const press of ['first', 'second']) {
      const pressed = seen.length;
      await takeLost.click();
      await expect.poll(() => requestSummary(seen.slice(pressed)).serverActionPosts, { message: `${press} press asks the server` }).toBe(1);
      await expect(takeLost).toBeEnabled();
      await expect(lost.getByRole('alert'), `${press} press: refused in the row`).toHaveText('Another Flight colleague took these flights first.');
      await expect(takeLost, `${press} press: focus is back on the button`).toBeFocused();
      await sleep(3_000);
      await expect(lost.getByRole('alert'), 'the refusal stays on screen').toBeVisible();
    }
    const holders = await q<{ who: string }>(`select distinct assignee_user_id as who from public.fulfilment_tasks where deal_id = $1 and department = 'flight'`, [flightDeals.lost]);
    expect(holders.map((h) => h.who), 'the colleague still has them').toEqual([USERS.flight2.id]);
    expect(new URL(page.url()).pathname, 'a refusal opens nothing').toBe('/app/flight');
    await go(page, list('all', flightRefs.lost));
    await expect(flightRow(flightDeals.lost), 'the next list shows who has them').toContainText(USERS.flight2.name);
    expect(await marked(page), 'no page was reloaded').toBe(true);
    await ctx.close();
  });

  test('Visa Take with the keyboard: one answer, then Tab goes on inside the new page', async ({ browser }, testInfo) => {
    test.setTimeout(6 * 60_000);
    const { ctx, page } = await session(browser, 'visa', secrets);
    const seen = watchRequests(page);
    const row = page.locator('main tr').filter({ has: page.locator(`a[href="/app/visa/${visaTask}"]`) });

    await page.goto(`/app/visa?show=not_taken&q=${visaRef}`);
    await mark(page);
    await expect(row).toContainText('Not taken yet');
    await sleep(3_000);
    const from = seen.length;
    const callsBefore = await dataApiCalls(FUNCTIONS);
    await row.getByRole('button', { name: /^Take/ }).press('Enter');
    await expect(page).toHaveURL(new RegExp(`/app/visa/${visaTask}\\?tab=work$`), { timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Take this task' })).toHaveCount(0);
    await sleep(4_000);
    const callsAfter = await dataApiCalls(FUNCTIONS);
    const take = requestSummary(seen.slice(from));
    await testInfo.attach('visa-take-from-queue.json', { contentType: 'application/json',
      body: JSON.stringify({ ...take, dataApiCalls: Object.fromEntries(FUNCTIONS.map((f) => [f, callsAfter[f]! - callsBefore[f]!])) }, null, 2) });
    expect(take.serverActionPosts, 'one press is one action').toBe(1);
    expect(take.pageGets, "the task page came in the action's own answer").toBe(0);
    expect(await claims([visaTask]), 'taken once').toBe(1);

    await page.keyboard.press('Tab');
    await expect(page.locator(':focus'), 'Tab reaches something on the new page').toBeVisible();

    await page.goBack();
    await expect.poll(() => new URL(page.url()).pathname).toBe('/app/visa');
    await expect(row, 'Back to the queue: the taken task left "Not taken"').toHaveCount(0);
    await go(page, `/app/visa?show=mine&q=${visaRef}`);
    await expect(row).toContainText('You');
    expect(await marked(page), 'no page was reloaded').toBe(true);
    await ctx.close();
  });
});
