import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { BOOK_RELIABILITY_TEXT, ID_PROOF_TEXT, REVISION_CONFIRM_DIALOG_TEXT } from '../../src/modules/fulfilment/contracts';
import { VISA_APPLICANT_WORD, VISA_TEXT } from '../../src/modules/visa/contracts';
import {
  HOTEL, ROUTES, USERS, type UserKey, VISA, allLiveOff, approveBooking, asUser, bookingWithTrip, configured, dayFromToday, freshDeal, prepareUsers, purchaseFile, q,
  restoreSwitches3, saveSwitches3, session, stamp, supplierConfirmedHotel, switchesOn3,
} from './acc3-real-support';

/**
 * Batch 1 release 2 (contract-release2.md 7.7) on the disposable local stack:
 * the ten pictured states, each at 1280 and 375 px and at 200 % zoom. Every
 * save, refusal and notice on these pages comes from the database; set-up
 * steps are SYNTHETIC FIXTURE STEPS through the commands the screens call.
 * Synthetic names only. The gallery file tests/e2e/b1r2-release2.e2e.ts covers
 * keyboard, focus, labels and axe of the Passengers card and its dialogs.
 */

test.skip(!configured, 'needs the real local stack (TEST_DATABASE_URL, Supabase URL and keys)');
test.setTimeout(12 * 60_000);
test.use({ actionTimeout: 30_000 });

const SHOTS = 'test-results/real-journey/b1r2';
const ONE = 'Synthetic Acc3 One';
const TWO = 'Synthetic Acc3 Two';
const OTHER = 'Synthetic Other Person';
const ADDED = 'Synthetic Added Person';
const DRAFT_FILE = 'draft-id.pdf';
const NEW_PASSPORT = 'SAMPLE0002';
const T = BOOK_RELIABILITY_TEXT;
const REASON = 'Synthetic: leave cover for two weeks';
const BRANCH_READ = 'SYNTHETIC FIXTURE: branch read scope for the release 2 journey';
const COLLEAGUE = 'a0000000-0000-4000-8000-000000000003';
const ADMIN = 'a0000000-0000-4000-8000-000000000007';

let secrets: Record<UserKey, string>;
/** What the pages showed, written beside the pictures. */
const facts: Record<string, unknown> = {};

test.beforeAll(async () => {
  mkdirSync(SHOTS, { recursive: true });
  await saveSwitches3();
  secrets = await prepareUsers();
  await switchesOn3({ changes: true, serviceChanges: true });
});
test.afterEach(() => {
  // Merged with the file: a failed test starts a new worker with an empty record.
  const file = `${SHOTS}/facts.json`;
  const before = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
  writeFileSync(file, JSON.stringify({ ...before, ...facts }, null, 2));
});
test.afterAll(async () => {
  await q(`update public.access_grants set revoked_at = now(), revoked_by = $2, revocation_reason = $3 where user_id = any($1::uuid[]) and reason = $3 and revoked_at is null`,
    [[USERS.manager.id, USERS.accA.id], ADMIN, BRANCH_READ]);
  await allLiveOff();
  await restoreSwitches3();
});

/** The same state at 1280 px, 375 px and 200 % zoom (640 px), scrolled to `at`; the page goes back to 1280 px.
 * `judgeWidth` false: a page of another package, whose width is written down only. */
async function shots(page: Page, name: string, at: Locator, judgeWidth = true) {
  const wider: Record<string, number> = {};
  for (const [label, width] of [['1280', 1280], ['375', 375], ['zoom200', 640]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await at.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    wider[label] = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    await page.screenshot({ path: `${SHOTS}/${name}-${label}.png` });
  }
  facts[`${name}: pixels wider than the window`] = wider;
  await page.setViewportSize({ width: 1280, height: 900 });
  if (judgeWidth) expect(Math.max(...Object.values(wider)), `${name} sideways scroll ${JSON.stringify(wider)}`).toBeLessThanOrEqual(0);
}

/**
 * A click on the page title, as a person makes on a page they opened: the bell then drops its "sound paused" mark,
 * which a freshly loaded page shows. The 375 px width of the page before that click is written down, not judged.
 */
async function firstClick(page: Page, name: string) {
  await page.setViewportSize({ width: 375, height: 900 });
  const bell = page.locator('button[data-tour="notices-bell"]').filter({ visible: true });
  await expect(bell).toBeVisible();
  facts[`${name}: before the first click at 375`] = {
    bell: await bell.getAttribute('aria-label'),
    wider: await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  };
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('heading', { level: 1 }).first().click();
  await expect(page.locator('button[data-tour="notices-bell"]').filter({ visible: true })).not.toHaveAccessibleName(/sound paused/);
}
/** SYNTHETIC FIXTURE STEP: read access to the Deals of this Deal's branch, revoked after the file. */
const grantBranchRead = (userId: string, dealId: string) => q(
  `insert into public.access_grants (user_id, permission_code, legal_entity_id, branch_id, reason, granted_by, starts_at)
    select $1, 'deal.read', d.legal_entity_id, d.branch_id, $3, $4, now() - interval '1 hour' from public.deals d where d.id = $2`,
  [userId, dealId, BRANCH_READ, ADMIN]);

// ---------------------------------------------------------------- drafts of a booking
const rvOf = async (versionId: string) => (await q<{ v: number }>('select row_version as v from public.booking_versions where id = $1', [versionId]))[0]!.v;
/** The party of the open draft, 2 adults, as the Customer & trip card saves it (the shared booking helper leaves it empty). */
async function twoAdults(versionId: string, trip: { start: string; end: string }) {
  await asUser(USERS.sales.id, 'select public.booking_trip_save($1, $2, $3::jsonb) as r', [versionId, await rvOf(versionId), JSON.stringify({
    destination: 'Synthetic City, Rajasthan', scope: 'domestic', start: trip.start, end: trip.end, paxTotal: 2, adults: 2, children: 0, infants: 0 })]);
}
/** A change of `itemIds`, asked by the Sales owner, with its version open to fill in. */
async function openChange(dealId: string, itemIds: string[], trip: { start: string; end: string }) {
  const made = await asUser<{ changeRequestId?: string; id?: string }>(USERS.sales.id, 'select public.booking_change_request_create($1, $2::jsonb, $3) as r', [dealId,
    JSON.stringify({ kind: 'change', itemIds, changeSummary: 'Synthetic: another person travels', reason: 'Synthetic: the customer asked for it' }), randomUUID()]);
  const id = made.changeRequestId ?? made.id!;
  const { versionId } = await asUser<{ versionId: string }>(USERS.sales.id, 'select public.booking_change_open_version($1, $2) as r', [id, randomUUID()]);
  await twoAdults(versionId, trip);
  return { id, versionId };
}
async function openFix(returnedVersionId: string, trip: { start: string; end: string }) {
  const { versionId } = await asUser<{ versionId: string }>(USERS.sales.id, 'select public.booking_open_revision($1) as r', [returnedVersionId]);
  await twoAdults(versionId, trip);
  return versionId;
}
const travellers = async (dealId: string) => (await q<{ seq: number; full_name: string }>(
  'select seq, full_name from public.deal_travellers where deal_id = $1 order by seq', [dealId])).map((t) => `${t.seq}:${t.full_name}`);
const storedFiles = async (dealId: string) => (await q<{ file_name: string }>(
  `select file_name from public.traveller_id_proofs where deal_id = $1 and status = 'stored' order by file_name`, [dealId])).map((f) => f.file_name);

// ---------------------------------------------------------------- the passengers card
const card = (page: Page) => page.locator('main');
const heading = (page: Page) => page.locator('#passengers-heading');
const nameBox = (page: Page, n: number) => card(page).getByLabel(`Passenger ${n} full name`);
const row = (page: Page, n: number) => card(page).getByRole('list', { name: 'Passengers' }).getByRole('listitem').nth(n - 1);
const adults = (page: Page) => card(page).getByRole('spinbutton', { name: 'Adults' });
const dialog = (page: Page) => page.getByRole('dialog');

async function openPassengers(page: Page, dealId: string) {
  await page.goto(`/app/deals/${dealId}/book/travellers`);
  await expect(nameBox(page, 1)).toBeVisible();
  await expect(nameBox(page, 2)).toBeVisible();
}
/** One passenger (the second one, unless told) gets another name: the question, "Change name", the note and the saved name. */
async function rename(page: Page, dealId: string, key: string, sentence: string, n: 1 | 2 = 2) {
  await nameBox(page, n).fill(OTHER);
  await nameBox(page, n).blur();
  await expect(dialog(page)).toContainText(T.renameRevisingTitle);
  await expect(dialog(page)).toContainText(sentence);
  await expect(dialog(page)).toContainText(`${n === 2 ? TWO : ONE} → ${OTHER}`);
  await shots(page, `${key}-a-question`, dialog(page));
  await dialog(page).getByRole('button', { name: T.renameConfirm }).click();
  await expect.poll(() => travellers(dealId), { timeout: 30_000 }).toEqual(n === 2 ? [`1:${ONE}`, `2:${OTHER}`] : [`1:${OTHER}`, `2:${TWO}`]);
  const note = card(page).getByText(ID_PROOF_TEXT.replacedWhenApproved.replace('{name}', OTHER));
  await expect(note).toBeVisible();
  await expect(row(page, n === 2 ? 1 : 2)).toContainText('ID proof attached');
  await expect(row(page, n)).toContainText('ID proof needed');
  await shots(page, `${key}-b-note`, note);
}
/** One adult less, then passenger 2 is removed: the question and the card after it. */
async function remove(page: Page, dealId: string, key: string, sentence: string) {
  await adults(page).fill('1');
  await adults(page).blur();
  await card(page).getByRole('button', { name: `Remove ${TWO}` }).click();
  await expect(dialog(page)).toContainText(`Remove ${TWO} from this booking?`);
  await expect(dialog(page)).toContainText(sentence);
  await shots(page, `${key}-a-question`, dialog(page));
  await dialog(page).getByRole('button', { name: 'Remove passenger' }).click();
  await expect.poll(() => travellers(dealId), { timeout: 30_000 }).toEqual([`1:${ONE}`]);
  await expect(nameBox(page, 1)).toHaveValue(ONE);
  await expect(nameBox(page, 2)).toHaveCount(0);
  await expect(page.locator('#why-passengers')).toHaveCount(0);
  await shots(page, `${key}-b-after`, heading(page));
}
async function openIdFiles(page: Page, who: string) {
  await card(page).getByRole('button', { name: `Attach ID proof for ${who}` }).click();
  await expect(dialog(page)).toContainText(`ID proof · ${who}`);
}
/** Attaches a synthetic PDF through the ID dialog, which closes after the upload. */
async function attachDraftFile(page: Page, dealId: string, who: string) {
  await openIdFiles(page, who);
  await dialog(page).locator('#idp-file').setInputFiles({ name: DRAFT_FILE, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n') });
  await dialog(page).getByRole('button', { name: `Attach ID proof for ${who}` }).click();
  await expect(dialog(page)).toHaveCount(0, { timeout: 60_000 });
  await expect.poll(() => storedFiles(dealId)).toEqual([DRAFT_FILE, 'id-1.pdf', 'id-2.pdf']);
}
/** The accepted passengers and their files, on the booking page and in the Passengers card of the next draft. */
async function acceptedIsBack(page: Page, dealId: string, key: string) {
  expect(await travellers(dealId)).toEqual([`1:${ONE}`, `2:${TWO}`]);
  expect(await storedFiles(dealId)).toEqual(['id-1.pdf', 'id-2.pdf']);
  await page.goto(`/app/deals/${dealId}/book`);
  const files = page.locator('section[aria-labelledby="book-id-proofs-heading"]');
  await expect(files).toContainText(ONE);
  await expect(files).toContainText(TWO);
  await expect(files).toContainText('id-1.pdf');
  await expect(files).toContainText('id-2.pdf');
  await expect(files).not.toContainText(DRAFT_FILE);
  await firstClick(page, `${key}-booking-page`);
  await shots(page, `${key}-booking-page`, page.locator('#book-id-proofs-heading'));
}
async function cardHasAccepted(page: Page, dealId: string, key: string) {
  await openPassengers(page, dealId);
  await expect(nameBox(page, 1)).toHaveValue(ONE);
  await expect(nameBox(page, 2)).toHaveValue(TWO);
  await expect(row(page, 1)).toContainText('ID proof attached');
  await expect(row(page, 2)).toContainText('ID proof attached');
  await firstClick(page, `${key}-card`);
  await shots(page, `${key}-card`, heading(page));
}

test('a change: a new name, what the desks see meanwhile, a withdraw, a passenger added, and a removal', async ({ browser }) => {
  const SLOT = 111;
  const dealId = await freshDeal(`B1R2CH-${stamp}`);
  const v = await bookingWithTrip(dealId, 40, 43, SLOT, { items: [['hotel', { ...HOTEL, checkIn: dayFromToday(40), checkOut: dayFromToday(43) }], ['visa', VISA]] });
  const passports = [1, 2].map((seq) => `Z${7300000 + SLOT * 10 + seq}`);
  await approveBooking(dealId, v.versionId);
  await supplierConfirmedHotel(dealId);
  const [visaTask] = await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'visa'`, [dealId]);
  await asUser(USERS.visa.id, 'select public.visa_task_claim($1) as r', [visaTask!.id]);
  const visa = await session(browser, 'visa', secrets);
  // The Deal page of the desk person before any draft, to compare with step 8.
  const deskHeader = async () => (await visa.page.locator('main').innerText()).split('\n').filter(Boolean).slice(0, 9);
  await visa.page.goto(ROUTES.deal(dealId, 'documents'));
  await expect(visa.page.getByRole('list', { name: 'Documents you can open' })).toContainText('id-1.pdf');
  facts['8 Deal page of the desk: before the draft'] = await deskHeader();
  const first = await openChange(dealId, [v.itemIds[0]!], v);
  const { ctx, page } = await session(browser, 'sales', secrets);

  // 1. Rename, and a file attached for the new person.
  await openPassengers(page, dealId);
  await firstClick(page, '1-change-rename');
  await rename(page, dealId, '1-change-rename', T.renameInChange);
  expect(await storedFiles(dealId)).toEqual(['id-1.pdf', 'id-2.pdf']);
  await attachDraftFile(page, dealId, OTHER);
  await expect(row(page, 2)).toContainText('ID proof attached');

  // 7. The Visa holder still works with the accepted booking.
  await visa.page.goto(`/app/visa/${visaTask!.id}?tab=work`);
  const people = visa.page.getByRole('region', { name: /Passengers and documents/ }).first();
  for (const text of [ONE, TWO, ...passports]) await expect(people).toContainText(text);
  await expect(visa.page.locator('main')).not.toContainText(OTHER);
  await firstClick(visa.page, '7-visa-a-work');
  await shots(visa.page, '7-visa-a-work', people);
  await visa.page.goto(`/app/visa/${visaTask!.id}?tab=details`);
  const visaMain = visa.page.locator('main');
  for (const text of ['id-1.pdf', 'id-2.pdf', TWO]) await expect(visaMain).toContainText(text);
  await expect(visaMain).not.toContainText(DRAFT_FILE);
  await expect(visaMain).not.toContainText(OTHER);
  await firstClick(visa.page, '7-visa-b-id-files');
  await shots(visa.page, '7-visa-b-id-files', visaMain.getByText('id-2.pdf').first());

  // 10. A passport number typed for the passenger Sales is renaming.
  await visa.page.goto(`/app/visa/${visaTask!.id}?tab=work`);
  const line = people.getByRole('row').filter({ hasText: TWO }).first();
  const edit = line.getByRole('button', { name: /^Edit/ });
  const isMenu = (await edit.getAttribute('aria-haspopup')) === 'menu';
  await edit.click();
  if (isMenu) await visa.page.getByRole('menuitem', { name: 'Edit details' }).click();
  const field = people.getByLabel(`Passport number for ${TWO}`);
  await field.fill('SAMPLE0001');
  await people.getByRole('row').filter({ has: visa.page.getByLabel(`Passport number for ${TWO}`) }).getByRole('button', { name: /^Save/ }).click();
  const refusal = people.getByText(VISA_TEXT.passengerNameChange);
  await expect(refusal).toBeVisible();
  await expect(field).toHaveValue('SAMPLE0001');
  await shots(visa.page, '10-visa-passport-refused', refusal);
  await expect(field).toHaveValue('SAMPLE0001');
  await visa.page.goto(`/app/visa/${visaTask!.id}?tab=work`);
  await expect(people).toContainText(passports[1]!);

  // 8. Accounts on its own page of the Deal: the accepted passengers and their files.
  const accounts = await session(browser, 'accA', secrets);
  await accounts.page.goto(ROUTES.accountsDeal(dealId, 'documents'));
  const proofs = accounts.page.getByRole('list', { name: 'Travellers and their ID proofs' });
  for (const text of [ONE, TWO, 'id-1.pdf', 'id-2.pdf']) await expect(proofs).toContainText(text);
  await expect(proofs).not.toContainText(DRAFT_FILE);
  await expect(proofs).not.toContainText(OTHER);
  await firstClick(accounts.page, '8-accounts-own-page');
  await shots(accounts.page, '8-accounts-own-page', proofs);

  // 8. The Deal documents list, as a desk person and as Accounts. Accounts opens the Deal page only with read access.
  await grantBranchRead(USERS.accA.id, dealId);
  for (const [who, desk] of [['visa', visa.page], ['accounts', accounts.page]] as const) {
    await desk.goto(ROUTES.deal(dealId, 'documents'));
    const list = desk.getByRole('list', { name: 'Documents you can open' });
    await expect(list).toContainText('id-1.pdf');
    await expect(list).toContainText('id-2.pdf');
    await expect(list).not.toContainText(DRAFT_FILE);
    if (who === 'visa') facts['8 Deal page of the desk: while the draft is open'] = await deskHeader();
    await firstClick(desk, `8-documents-${who}`);
    facts[`8 documents: ${who}`] = await list.getByRole('listitem').allInnerTexts();
    await shots(desk, `8-documents-${who}`, list);
  }
  await accounts.ctx.close();

  // 5. Withdraw on the Deal page.
  await page.goto(ROUTES.deal(dealId, 'services'));
  await card(page).getByRole('button', { name: /^Withdraw / }).click();
  await dialog(page).getByRole('textbox').fill('Synthetic: the customer keeps the first plan');
  await dialog(page).getByRole('button', { name: 'Withdraw the request' }).click();
  await expect.poll(async () => (await q<{ status: string }>('select status from public.booking_change_requests where id = $1', [first.id]))[0]!.status, { timeout: 30_000 }).toBe('withdrawn');
  await acceptedIsBack(page, dealId, '5-after-withdraw-a');
  await openChange(dealId, [v.itemIds[0]!], v);
  await cardHasAccepted(page, dealId, '5-after-withdraw-b');

  // 4. A passenger added.
  await adults(page).fill('3');
  await adults(page).blur();
  await nameBox(page, 3).fill(ADDED);
  await nameBox(page, 3).blur();
  await expect.poll(() => travellers(dealId), { timeout: 30_000 }).toEqual([`1:${ONE}`, `2:${TWO}`, `3:${ADDED}`]);
  await expect(dialog(page)).toHaveCount(0);
  await expect(row(page, 3)).toContainText('ID proof needed');
  await shots(page, '4-change-added', nameBox(page, 3));
  // Taken off again, so the next step starts from the two accepted passengers.
  await adults(page).fill('2');
  await adults(page).blur();
  await card(page).getByRole('button', { name: `Remove ${ADDED}` }).click();
  await dialog(page).getByRole('button', { name: 'Remove passenger' }).click();
  await expect.poll(() => travellers(dealId), { timeout: 30_000 }).toEqual([`1:${ONE}`, `2:${TWO}`]);

  // 2. A removal; the accepted files stay stored.
  await remove(page, dealId, '2-change-remove', T.removeInChange);
  expect(await storedFiles(dealId)).toEqual(['id-1.pdf', 'id-2.pdf']);
  await visa.ctx.close();
  await ctx.close();
});

test('the fix of a returned booking: a new name, ID files, a discard, and a removal', async ({ browser }) => {
  const dealId = await freshDeal(`B1R2FX-${stamp}`);
  const v = await bookingWithTrip(dealId, 40, 43, 112);
  await asUser(USERS.accA.id, 'select public.accounts_review_return($1, $2, $3) as r', [v.versionId, 'Synthetic: check the passenger names', randomUUID()]);
  await openFix(v.versionId, v);
  const { ctx, page } = await session(browser, 'sales', secrets);
  page.on('dialog', (d) => void d.accept());
  await openPassengers(page, dealId);

  // 6. The accepted file stays; the file attached in this fix goes.
  await attachDraftFile(page, dealId, ONE);
  await openIdFiles(page, ONE);
  const files = dialog(page).getByRole('list', { name: `ID proof files of ${ONE}` });
  await expect(files.getByRole('listitem')).toHaveCount(2);
  await files.getByRole('button', { name: 'Remove id-1.pdf' }).click();
  const kept = files.getByRole('listitem').filter({ hasText: 'id-1.pdf' }).getByRole('alert');
  await expect(kept).toHaveText(ID_PROOF_TEXT.acceptedFileKept);
  await shots(page, '6-fix-id-file-a-accepted-stays', kept);
  expect(await storedFiles(dealId)).toEqual([DRAFT_FILE, 'id-1.pdf', 'id-2.pdf']);
  await files.getByRole('button', { name: `Remove ${DRAFT_FILE}` }).click();
  await expect(files.getByRole('listitem')).toHaveCount(1);
  await expect.poll(() => storedFiles(dealId)).toEqual(['id-1.pdf', 'id-2.pdf']);
  await shots(page, '6-fix-id-file-b-draft-file-removed', files);
  await dialog(page).getByRole('button', { name: 'Done' }).click();

  // 3. Rename.
  await rename(page, dealId, '3-fix-rename', T.renameInFix);
  expect(await storedFiles(dealId)).toEqual(['id-1.pdf', 'id-2.pdf']);

  // 5. Discard, then the next fix.
  await page.goto(`/app/deals/${dealId}/book/finish`);
  await page.getByRole('button', { name: 'Discard this fix' }).click();
  await page.getByRole('button', { name: 'Yes, discard my changes' }).click();
  await expect.poll(() => travellers(dealId), { timeout: 30_000 }).toEqual([`1:${ONE}`, `2:${TWO}`]);
  await acceptedIsBack(page, dealId, '5-after-discard-a');
  await openFix(v.versionId, v);
  await cardHasAccepted(page, dealId, '5-after-discard-b');

  // 3. Removal.
  await remove(page, dealId, '3-fix-remove', T.removeInFix);
  expect(await storedFiles(dealId)).toEqual(['id-1.pdf', 'id-2.pdf']);
  await ctx.close();
});

test('the previous holder reads in the bell which work moved: booked work, and work in progress', async ({ browser }) => {
  const dealId = await freshDeal(`B1R2MV-${stamp}`);
  const stay = { checkIn: dayFromToday(40), checkOut: dayFromToday(43) };
  const SECOND = 'Synthetic Second Hotel (e2e)';
  const v = await bookingWithTrip(dealId, 40, 43, 113, { items: [['hotel', { ...HOTEL, ...stay }], ['hotel', { ...HOTEL, ...stay, hotelName: SECOND }]] });
  await approveBooking(dealId, v.versionId);
  const { taskId: booked } = await supplierConfirmedHotel(dealId);
  const [other] = await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'purchase' and id <> $2`, [dealId, booked]);
  const working = other!.id;
  await asUser(USERS.purchase.id, 'select public.purchase_task_claim($1) as r', [working]);
  // A Manager needs this read access to open a Purchase task.
  await grantBranchRead(USERS.manager.id, dealId);
  const assignee = async (id: string) => (await q<{ a: string }>('select assignee_user_id as a from public.fulfilment_tasks where id = $1', [id]))[0]!.a;

  const mgr = await session(browser, 'manager', secrets);
  await mgr.page.goto(ROUTES.purchaseTask(booked));
  const move = mgr.page.getByRole('form', { name: 'Move this booked work' });
  await move.getByLabel('Move to').selectOption(COLLEAGUE);
  await move.getByLabel('Why are you moving this work?').fill(REASON);
  await move.getByRole('button', { name: 'Move this booked work' }).click();
  await expect.poll(() => assignee(booked), { timeout: 30_000 }).toBe(COLLEAGUE);
  await mgr.page.goto(ROUTES.purchaseTask(working));
  const reassign = mgr.page.getByRole('form', { name: 'Reassign task' });
  await reassign.getByLabel('Move to').selectOption(COLLEAGUE);
  await reassign.getByRole('button', { name: 'Reassign task' }).click();
  await expect.poll(() => assignee(working), { timeout: 30_000 }).toBe(COLLEAGUE);
  await mgr.ctx.close();

  // 9. One notice for each piece of work, with the service name.
  for (const task of [booked, working]) {
    expect((await q<{ n: number }>(`select count(*)::int as n from public.staff_notices where kind = 'task_moved_away' and task_id = $1 and recipient_user_id = $2`,
      [task, USERS.purchase.id]))[0]!.n).toBe(1);
  }
  const before = await session(browser, 'purchase', secrets);
  for (const width of [1280, 375]) {
    await before.page.setViewportSize({ width, height: 900 });
    await before.page.goto('/app');
    // One bell in the sidebar and one in the top bar: the layout shows one of them.
    await before.page.locator('button[data-tour="notices-bell"]').filter({ visible: true }).click();
    await expect(before.page.getByRole('heading', { name: 'Notices' }).filter({ visible: true }).first()).toBeVisible();
    // Several notices about one Deal are one line that opens.
    const updates = before.page.getByRole('dialog', { name: 'Notices' }).locator('details').filter({ hasText: `updates on B1R2MV-${stamp}` });
    await updates.locator('summary').click();
    for (const hotel of [HOTEL.hotelName, SECOND]) {
      const name = hotel.replace(/[()]/g, '\\$&');
      await expect(updates.getByText(new RegExp(`${name}.* was moved to another person by the Manager\\.$`)).filter({ visible: true }).first()).toBeVisible();
    }
    await before.page.waitForTimeout(600);
    await before.page.screenshot({ path: `${SHOTS}/9-bell-previous-holder-${width}.png` });
  }
  await before.ctx.close();
});

// ---------------------------------------------------------------- after a fix is submitted or a change is applied
/** The passport details of the new passenger, saved by Sales in the draft. */
async function newPassport(dealId: string, seq: 1 | 2) {
  const [saved] = await q<{ v: number }>(`select i.row_version as v from public.traveller_identities i join public.deal_travellers t on t.id = i.traveller_id
    where t.deal_id = $1 and t.seq = $2`, [dealId, seq]);
  await asUser(USERS.sales.id, 'select public.traveller_identity_save($1, $2, $3, $4::jsonb) as r', [dealId, seq, saved?.v ?? 0, JSON.stringify({ dateOfBirth: '1988-03-09',
    nationality: 'Indian', passportNumber: NEW_PASSPORT, passportExpiry: '2031-06-30' })]);
}
const issuesOf = async (versionId: string) => (await asUser<{ issues: string[] }>(USERS.sales.id, 'select public.booking_readiness($1) as r', [versionId])).issues;
const fileIds = async (dealId: string) => q<{ id: string; file_name: string; status: string; removed_reason: string | null }>(
  'select id, file_name, status, removed_reason from public.traveller_id_proofs where deal_id = $1 order by file_name', [dealId]);
const times = (text: string, part: string) => text.split(part).length - 1;
/** `visaTells`: the sentences in which the Visa page names the earlier passenger on purpose (its own "what changed" record); `removed`: the passenger taken off the booking. */
type Outcome = { visaTells: string[]; removed: string | null; names: string[]; oldNames: string[]; files: string[]; oldFiles: string[]; passports: string[]; oldPassports: string[] };
/**
 * The Deal page, the booking page, the Visa page and the Accounts page show the new list; no old name, passport or file is left on them.
 * The Visa page alone names the earlier passenger: in the sentences of `visaTells`, in the row it keeps, marked removed, and,
 * for a removed passenger, in the "Applicants" value and in the "Visa costs per traveller" row. An earlier name anywhere
 * else counts as left, and an earlier passport number or file name counts as left everywhere, in these places too.
 */
async function newListEverywhere(browser: Parameters<typeof session>[0], dealId: string, visaTaskId: string, key: string, want: Outcome) {
  const sales = await session(browser, 'sales', secrets);
  const visa = await session(browser, 'visa', secrets);
  const accounts = await session(browser, 'accA', secrets);
  const left: string[] = [];
  const read = async (page: Page, where: string, url: string, present: string[]) => {
    await page.goto(url);
    const main = page.locator('main');
    for (const text of present) await expect.soft(main, `${where} shows ${text}`).toContainText(text);
    const words = await main.innerText();
    for (const old of [...want.oldFiles, ...want.oldPassports]) if (words.includes(old)) left.push(`${where}: ${old}`);
    if (where.startsWith('visa')) {
      const all = (await main.textContent()) ?? '';
      const told = [
        ...want.visaTells.flatMap((t) => Array<string>(times(all, t)).fill(t)),
        ...(await main.getByRole('row').filter({ hasText: VISA_APPLICANT_WORD.removed }).allTextContents()),
      ];
      if (want.removed) {
        // The "Applicants" value and the costs row of a removed passenger: both screens are unchanged by this release.
        const applicants = main.locator('dl > div').filter({ has: page.locator('dt', { hasText: /^Applicants$/ }) }).locator('dd');
        const costs = main.getByRole('region', { name: 'Visa costs per traveller', exact: true }).getByRole('row').filter({ hasText: want.removed });
        const place = where === 'visa-details' ? applicants : costs;
        await expect.soft(place, `${where}: one place names the removed passenger`).toHaveCount(1);
        if (where === 'visa-details') await expect.soft(applicants).toHaveText([...want.names, want.removed].join(', '));
        told.push(...(await place.allTextContents()));
      }
      facts[`${key}: ${where} names the earlier passenger in`] = told;
      for (const old of want.oldNames) if (times(all, old) !== told.reduce((n, t) => n + times(t, old), 0)) left.push(`${where}: ${old}`);
    } else {
      for (const old of want.oldNames) if (words.includes(old)) left.push(`${where}: ${old}`);
    }
    await firstClick(page, `${key}-${where}`);
    const at = main.getByText(present[0]!).filter({ visible: true }).first();
    await shots(page, `${key}-${where}`, (await at.count()) > 0 ? at : main, false);
  };
  await read(sales.page, 'deal-services', ROUTES.deal(dealId, 'services'), ['Synthetic Hotel (e2e)']);
  await read(sales.page, 'deal-documents', ROUTES.deal(dealId, 'documents'), want.files);
  await read(sales.page, 'booking', `/app/deals/${dealId}/book`, [...want.names, ...want.files]);
  await read(visa.page, 'visa-work', `/app/visa/${visaTaskId}?tab=work`, [...want.names, ...want.passports]);
  await read(visa.page, 'visa-details', `/app/visa/${visaTaskId}?tab=details`, [...want.names, ...want.files]);
  // The desk checks the new passenger: the note in the row goes, the new name stays.
  await visa.page.goto(`/app/visa/${visaTaskId}?tab=work`);
  const okChecked = visa.page.locator('main').getByRole('button', { name: /^OK, checked/ });
  await expect(okChecked).toHaveCount(1);
  await okChecked.click();
  await expect(okChecked).toHaveCount(0, { timeout: 30_000 });
  await read(visa.page, 'visa-work-checked', `/app/visa/${visaTaskId}?tab=work`, [...want.names, ...want.passports]);
  await expect.soft(visa.page.locator('main')).not.toContainText('The booking changed this traveller');
  await read(accounts.page, 'accounts-package', ROUTES.accountsDeal(dealId, 'package'), ['Synthetic']);
  await read(accounts.page, 'accounts-documents', ROUTES.accountsDeal(dealId, 'documents'), [...want.names, ...want.files]);
  // The files: the kept ones open for the desk and for Accounts, the replaced ones open for nobody.
  const opened: Record<string, number[]> = {};
  for (const f of await fileIds(dealId)) {
    const answers: number[] = [];
    for (const who of [sales, visa, accounts]) answers.push((await who.page.request.get(`/app/id-proofs/${f.id}`, { maxRedirects: 0 })).status());
    opened[`${f.file_name}: ${f.status}${f.removed_reason ? ` (${f.removed_reason})` : ''}`] = answers;
    if (want.oldFiles.includes(f.file_name)) {
      expect.soft(f.status, `${f.file_name} is removed`).toBe('removed');
      for (const a of answers) expect.soft(a, `${f.file_name} does not open`).toBeGreaterThanOrEqual(400);
    }
  }
  facts[`${key}: file answers for Sales, Visa, Accounts`] = opened;
  facts[`${key}: old words found`] = left;
  expect(await storedFiles(dealId)).toEqual([...want.files].sort());
  expect.soft(left, 'no old name, passport number or file is left').toEqual([]);
  for (const s of [sales, visa, accounts]) await s.ctx.close();
}
async function hotelAndVisa(prefix: string, slot: number) {
  const dealId = await freshDeal(`${prefix}-${stamp}`);
  const v = await bookingWithTrip(dealId, 40, 43, slot, { items: [['hotel', { ...HOTEL, checkIn: dayFromToday(40), checkOut: dayFromToday(43) }], ['visa', VISA]] });
  const passports = [1, 2].map((seq) => `Z${7300000 + slot * 10 + seq}`);
  const [task] = await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'visa'`, [dealId]);
  return { dealId, v, passports, visaTaskId: task!.id };
}

test('a fix with a new name and a removal is submitted: every page shows the new list only', async ({ browser }) => {
  const { dealId, v, passports, visaTaskId } = await hotelAndVisa('B1R2FS', 114);
  await asUser(USERS.visa.id, 'select public.visa_task_claim($1) as r', [visaTaskId]);
  await asUser(USERS.accA.id, 'select public.accounts_review_return($1, $2, $3) as r', [v.versionId, 'Synthetic: check the passenger names', randomUUID()]);
  const fixId = await openFix(v.versionId, v);
  const { ctx, page } = await session(browser, 'sales', secrets);
  page.on('dialog', (d) => void d.accept());

  await openPassengers(page, dealId);
  await firstClick(page, '11-fix-submit-passengers');
  await rename(page, dealId, '11-fix-submit-rename', T.renameInFix, 1);
  await attachDraftFile(page, dealId, OTHER);
  // One adult less, then the passenger past the count is removed.
  await adults(page).fill('1');
  await adults(page).blur();
  await card(page).getByRole('button', { name: `Remove ${TWO}` }).click();
  await expect(dialog(page)).toContainText(`Remove ${TWO} from this booking?`);
  await dialog(page).getByRole('button', { name: 'Remove passenger' }).click();
  await expect.poll(() => travellers(dealId), { timeout: 30_000 }).toEqual([`1:${OTHER}`]);
  // The count is typed again on the loaded page, where one passenger is named.
  const adultsSaved = async () => (await q<{ n: number | null }>('select adults_count as n from public.booking_versions where id = $1', [fixId]))[0]!.n;
  await page.waitForTimeout(8_000);
  facts['11 adults 8 seconds after the removal: page, saved'] = [await adults(page).inputValue(), await adultsSaved()];
  await shots(page, '11-fix-submit-after-removal', heading(page));
  await page.goto(`/app/deals/${dealId}/book/travellers`);
  await expect(nameBox(page, 1)).toHaveValue(OTHER);
  facts['11 adults after the removal and a reload'] = await adults(page).inputValue();
  await adults(page).fill('1');
  await adults(page).blur();
  await expect.poll(adultsSaved, { timeout: 30_000 }).toBe(1);
  // SYNTHETIC FIXTURE STEP: the hotel is for one adult too, as the services step saves it.
  facts['11 issues while the hotel is still for two adults'] = await issuesOf(fixId);
  await asUser(USERS.sales.id, 'select public.service_item_save($1, $2, $3, $4::jsonb, $5::bigint) as r', [v.itemIds[0], fixId, await rvOf(fixId),
    JSON.stringify({ ...HOTEL, checkIn: v.start, checkOut: v.end, adults: 1 }), '99999999']);
  await newPassport(dealId, 1);

  await page.goto(`/app/deals/${dealId}/book/finish`);
  facts['11 issues before the acceptance and the change type'] = await issuesOf(fixId);
  await firstClick(page, '11-fix-submit-finish');
  await page.getByLabel('Screenshot or PDF of the customer saying yes').setInputFiles({ name: 'synthetic-acceptance.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n') });
  await expect(page.locator('section#ok')).toContainText('synthetic-acceptance.pdf', { timeout: 30_000 });
  await page.reload();
  const review = page.getByRole('button', { name: 'Review and submit' });
  if (await review.isVisible()) await review.click();
  const submit = page.locator('main').getByRole('region', { name: 'Submit' });
  await submit.locator('#bk-class-customer_material').check();
  await submit.getByRole('button', { name: 'Save the change type' }).click();
  await expect.poll(() => issuesOf(fixId), { timeout: 30_000 }).toEqual([]);
  await expect(submit.getByRole('button', { name: REVISION_CONFIRM_DIALOG_TEXT.confirmLabel })).not.toHaveAttribute('aria-disabled', 'true');
  await submit.getByRole('button', { name: REVISION_CONFIRM_DIALOG_TEXT.confirmLabel }).click();
  await expect(dialog(page)).toContainText(REVISION_CONFIRM_DIALOG_TEXT.title);
  await shots(page, '11-fix-submit-question', dialog(page));
  await dialog(page).getByRole('button', { name: REVISION_CONFIRM_DIALOG_TEXT.confirmLabel }).click();
  await expect.poll(async () => (await q<{ s: string }>('select status as s from public.booking_versions where id = $1', [fixId]))[0]!.s, { timeout: 60_000 }).toBe('confirmed');
  await ctx.close();

  await newListEverywhere(browser, dealId, visaTaskId, '11-after-the-fix', {
    visaTells: [`Renamed: ${ONE} → ${OTHER}.`, `The booking changed this traveller: ${ONE} → ${OTHER}.`, `Removed from the booking: ${TWO}.`], removed: TWO,
    names: [OTHER], oldNames: [ONE, TWO], files: [DRAFT_FILE], oldFiles: ['id-1.pdf', 'id-2.pdf'], passports: [NEW_PASSPORT], oldPassports: passports });
});

test('a change with a new name is approved by the Manager and applied: every page shows the new list only', async ({ browser }) => {
  const { dealId, v, passports, visaTaskId } = await hotelAndVisa('B1R2CA', 115);
  await approveBooking(dealId, v.versionId);
  const hotel = await supplierConfirmedHotel(dealId);
  await asUser(USERS.visa.id, 'select public.visa_task_claim($1) as r', [visaTaskId]);
  const change = await openChange(dealId, [v.itemIds[0]!], v);
  const { ctx, page } = await session(browser, 'sales', secrets);

  await openPassengers(page, dealId);
  await firstClick(page, '12-change-apply-passengers');
  await rename(page, dealId, '12-change-apply-rename', T.renameInChange);
  await attachDraftFile(page, dealId, OTHER);
  await newPassport(dealId, 2);
  await page.goto(`/app/deals/${dealId}/book/finish`);
  const mode = page.locator('#change-mode');
  facts['12 Send change after the new name only'] = await mode.innerText();
  await firstClick(page, '12-change-apply-new-name-only');
  await shots(page, '12-change-apply-new-name-only', mode);
  // The hotel of the request also changes: a special request.
  await asUser(USERS.sales.id, 'select public.service_item_save($1, $2, $3, $4::jsonb, $5::bigint) as r', [v.itemIds[0], change.versionId, await rvOf(change.versionId),
    JSON.stringify({ ...HOTEL, checkIn: v.start, checkOut: v.end, specialRequests: 'Synthetic: a quiet room' }), '99999999']);
  expect(await issuesOf(change.versionId)).toEqual([]);
  await page.reload();
  await mode.getByRole('button', { name: 'Send change' }).click();
  await dialog(page).getByRole('button', { name: 'Send the change' }).click();
  const request = async () => (await q<{ status: string; ref_no: string }>('select status, ref_no from public.booking_change_requests where id = $1', [change.id]))[0]!;
  await expect.poll(async () => (await request()).status, { timeout: 30_000 }).toBe('requested');
  await ctx.close();
  // Sent, not approved: the accepted list stays.
  expect(await storedFiles(dealId)).toEqual([DRAFT_FILE, 'id-1.pdf', 'id-2.pdf']);

  const mgr = await session(browser, 'manager', secrets);
  await mgr.page.goto(ROUTES.approvals);
  const item = mgr.page.getByRole('row').filter({ hasText: (await request()).ref_no });
  await expect(item).toBeVisible();
  facts['12 what the Manager reads'] = await item.innerText();
  await firstClick(mgr.page, '12-change-apply-manager');
  await shots(mgr.page, '12-change-apply-manager', item, false);
  await item.getByRole('button', { name: /^Details of/ }).click();
  const details = dialog(mgr.page);
  await expect(details).toContainText((await request()).ref_no);
  facts['12 what the Manager reads in the details'] = await details.innerText();
  await shots(mgr.page, '12-change-apply-manager-details', details, false);
  await mgr.page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await item.getByRole('button', { name: /^Approve/ }).click();
  const confirm = mgr.page.getByRole('alertdialog');
  await expect(confirm).toContainText(`Approve ${(await request()).ref_no}?`);
  await confirm.getByRole('button', { name: 'Approve this version' }).click();
  await expect.poll(async () => (await request()).status, { timeout: 60_000 }).toBe('approved');
  await mgr.ctx.close();
  // Approved, waiting for the supplier: the accepted booking and its files still stand.
  expect(await storedFiles(dealId)).toEqual([DRAFT_FILE, 'id-1.pdf', 'id-2.pdf']);
  expect((await q<{ s: string }>('select status as s from public.booking_versions where id = $1', [v.versionId]))[0]!.s).toBe('confirmed');
  // SYNTHETIC FIXTURE STEP: Purchase records the supplier's answer, within the budget, and the change is applied.
  const [recon] = await q<{ id: string; row_version: number }>('select id, row_version from public.task_reconfirmations where change_request_id = $1', [change.id]);
  await asUser(USERS.purchase.id, 'select public.task_reconfirm_record($1, $2, $3::jsonb, $4) as r', [recon!.id, recon!.row_version, JSON.stringify({
    newRatePaise: '300000', supplierFeePaise: '0', newReference: `SYN-B1R2-${stamp}`, evidenceId: await purchaseFile(hotel.taskId, 'supplier_confirmation'), note: null }), randomUUID()]);
  await expect.poll(async () => (await request()).status, { timeout: 60_000 }).toBe('applied');
  expect((await q<{ s: string }>('select status as s from public.booking_versions where id = $1', [change.versionId]))[0]!.s).toBe('confirmed');

  await newListEverywhere(browser, dealId, visaTaskId, '12-after-the-change', {
    visaTells: [`Renamed: ${TWO} → ${OTHER}.`, `The booking changed this traveller: ${TWO} → ${OTHER}.`], removed: null,
    names: [ONE, OTHER], oldNames: [TWO], files: [DRAFT_FILE, 'id-1.pdf'], oldFiles: ['id-2.pdf'], passports: [passports[0]!, NEW_PASSPORT], oldPassports: [passports[1]!] });
});

// ---------------------------------------------------------------- two tabs
/** Every moment `sentence` appears on or leaves the page, also when the page moves on right after it. */
async function watchFor(page: Page, sentence: string) {
  const seen: { shown: boolean; at: number }[] = [];
  await page.exposeFunction('b1r2Seen', (shown: boolean) => void seen.push({ shown, at: Date.now() }));
  await page.evaluate((s) => {
    let was = false;
    new MutationObserver(() => {
      const now = document.body.innerText.includes(s);
      if (now !== was) (window as unknown as { b1r2Seen: (shown: boolean) => void }).b1r2Seen(now);
      was = now;
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, sentence);
  return seen;
}
/** The passport rows and every ID file record of the Deal, whatever their state. */
const written = async (dealId: string) => ({
  identities: await q('select to_jsonb(i) as row from public.traveller_identities i join public.deal_travellers t on t.id = i.traveller_id where t.deal_id = $1 order by t.seq', [dealId]),
  files: await q('select to_jsonb(f) as row from public.traveller_id_proofs f where f.deal_id = $1 order by f.id', [dealId]),
});

test('two tabs: a fix is discarded in the second, and the first still shows the new name: its ID file and its passport details are refused', async ({ browser }) => {
  const dealId = await freshDeal(`B1R2TT-${stamp}`);
  const v = await bookingWithTrip(dealId, 40, 43, 116);
  await asUser(USERS.accA.id, 'select public.accounts_review_return($1, $2, $3) as r', [v.versionId, 'Synthetic: check the passenger names', randomUUID()]);
  const { ctx, page: second } = await session(browser, 'sales', secrets);
  second.on('dialog', (d) => void d.accept());

  const attach = async (first: Page) => {
    await openIdFiles(first, OTHER);
    await dialog(first).locator('#idp-file').setInputFiles({ name: DRAFT_FILE, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n') });
    await dialog(first).getByRole('button', { name: `Attach ID proof for ${OTHER}` }).click();
  };
  const savePassport = async (first: Page) => {
    await first.locator('#passengers-2-details').click();
    await dialog(first).locator('#pax-dob').fill('1988-03-09');
    await dialog(first).getByRole('button', { name: 'Save passenger' }).click();
  };
  for (const [key, act, sentence, nextFix] of [
    ['13-two-tabs-attach', attach, ID_PROOF_TEXT.travellerChanged, false],
    ['13-two-tabs-save', savePassport, T.passengerChanged, false],
    ['13-two-tabs-save-next-fix', savePassport, T.passengerChanged, true],
  ] as const) {
    await openFix(v.versionId, v);
    const first = await ctx.newPage();
    first.on('dialog', (d) => void d.accept());
    await openPassengers(first, dealId);
    await firstClick(first, key);
    await nameBox(first, 2).fill(OTHER);
    await nameBox(first, 2).blur();
    await dialog(first).getByRole('button', { name: T.renameConfirm }).click();
    await expect.poll(() => travellers(dealId), { timeout: 30_000 }).toEqual([`1:${ONE}`, `2:${OTHER}`]);
    await expect(row(first, 2)).toContainText('ID proof needed');

    await second.goto(`/app/deals/${dealId}/book/finish`);
    await second.getByRole('button', { name: 'Discard this fix' }).click();
    await second.getByRole('button', { name: 'Yes, discard my changes' }).click();
    await expect.poll(() => travellers(dealId), { timeout: 30_000 }).toEqual([`1:${ONE}`, `2:${TWO}`]);
    if (nextFix) await openFix(v.versionId, v);
    const before = await written(dealId);

    // The first tab was not told: it still shows the new name.
    await expect(nameBox(first, 2)).toHaveValue(OTHER);
    const seen = await watchFor(first, sentence);
    await act(first);
    await expect.poll(() => seen.length, { message: `${key}: the first tab says why`, timeout: 30_000 }).toBeGreaterThan(0);
    await first.waitForTimeout(6_000);
    const gone = seen.find((s) => !s.shown);
    facts[`${key}: the sentence`] = { still: await first.locator('body').innerText().then((t) => t.includes(sentence)), shownForMs: gone ? gone.at - seen[0]!.at : null, page: new URL(first.url()).pathname.replace(dealId, '<deal>') };
    await first.screenshot({ path: `${SHOTS}/${key}-after-1280.png` });
    expect(await written(dealId), `${key}: nothing is written`).toEqual(before);
    expect(await travellers(dealId)).toEqual([`1:${ONE}`, `2:${TWO}`]);
    expect(await storedFiles(dealId)).toEqual(['id-1.pdf', 'id-2.pdf']);
    await first.close();
  }
  await ctx.close();
});
