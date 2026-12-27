import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import {
  ROUTES, USERS, type UserKey, allowedOutbound, approveBooking, asUser, bookingWithTrip, configured, dayFromToday, entityId, freshDeal, noServiceWorker,
  prepareUsers, q, restoreSwitches3, saveSwitches3, session, stamp, switchesOn3, verifiedCash,
} from './acc3-real-support';

/**
 * Accounts Phase 3 test plan 16.4, journeys 3 (write-off, 6.6) and 4 (Tally
 * import file and matching upload, 7.1-7.4), in the declutter form (build
 * contract sections 2 and 8, owner 3 December 2026). Production build on the
 * disposable stack, synthetic data only.
 *
 * Small balances (write-offs) and Tally are hidden areas
 * (src/app/app/hidden-areas.ts: `small_balances` and `tally`, which also
 * closes the mapping under Settings › Accounts; issues batch 6 reopened
 * `accounts_settings` itself).
 * Before the change these journeys proposed, approved and undid a write-off
 * through Accounts › Small balances and Approvals, and made, downloaded and
 * matched a Tally file through Accounts › Tally. None of those screens can be
 * opened now, so the journeys prove the closure, with the per-entity
 * write-off and Tally switches On for the run (the hidden area wins over the
 * switch):
 *
 *   3. for Accounts and the branch Manager: no menu link, and Accounts ›
 *      Small balances and its monthly list show "Page not found" (a kept
 *      page opens first, so the session is good);
 *   4. for Accounts, with a real Tally file made through the database
 *      command: no menu link; Accounts › Tally, the file's left-out list, a
 *      match page, Settings › Accounts and its Tally mapping show "Page not
 *      found"; the file's XML and CSV downloads answer 404 and no download is
 *      audited.
 *
 * The old rules stay covered by the database suites:
 * tests/db/acc3-b-write-off.test.ts, tests/db/acc2d-tally-notices.test.ts
 * and the Tally suites. Item 9: the CRM never contacts Tally (no outbound
 * request).
 */

test.describe.configure({ mode: 'serial' });
test.skip(!configured, 'needs the real local stack (TEST_DATABASE_URL, Supabase URL and keys)');
test.setTimeout(15 * 60_000);
test.use({ actionTimeout: 30_000 });

let secrets: Record<UserKey, string>;
test.beforeAll(async () => {
  await saveSwitches3();
  secrets = await prepareUsers();
  await switchesOn3({ writeOff: true, tallyXml: true });
});
test.afterAll(async () => {
  await restoreSwitches3();
});

/** The closed Small balances pages (contract 2.1). */
const SMALL_BALANCES_PAGES = [ROUTES.smallBalances, `${ROUTES.smallBalances}/monthly`] as const;

/** Declutter (contract section 2): a hidden address shows the "Page not found" screen and never sends to sign-in. */
async function expectNotFound(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
  await expect(page, path).not.toHaveURL(/\/sign-in/);
}

/** A kept address opens inside the staff frame (positive control for expectNotFound). */
async function expectOpen(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByRole('navigation', { name: 'Main' }), path).toBeVisible();
  await expect(page.getByText('Page not found', { exact: true }), path).toHaveCount(0);
}

/**
 * SYNTHETIC FIXTURE STEP: the Deal's billing profile gets a customer party (owner SQL), then Accounts names its Tally
 * ledger through C1. ASSUMPTION: party_id / party_copied_at may be set on an existing billing profile by the owner.
 */
async function partyWithTallyName(dealId: string, name: string): Promise<string> {
  const e = await entityId();
  const party = (await q<{ id: string }>(`insert into public.customer_parties (legal_entity_id, party_type, name, created_by, updated_by)
    values ($1, 'personal', $2, $3, $3) returning id`, [e, `Synthetic Party ${stamp}-${name}`, USERS.sales.id]))[0]!.id;
  await q('update public.customer_billing_profiles set party_id = $2, party_copied_at = now() where deal_id = $1', [dealId, party]);
  const rv = (await q<{ v: number }>('select row_version as v from public.customer_parties where id = $1', [party]))[0]!.v;
  await asUser(USERS.accA.id, 'select public.customer_party_tally_name_set($1, $2, $3, $4) as r', [party, rv, name, randomUUID()]);
  return party;
}

/** Fills every mapping row whose ledgers or voucher type are blank with synthetic names (Accounts, audited). */
async function fillMapping(): Promise<void> {
  const list = await asUser<{ rows: Array<{ mappingId: string; rowVersion: number; rowKind: string; debitLedger: string | null; creditLedger: string | null;
    voucherType: string | null }> }>(USERS.accA.id, 'select public.tally_mapping_list($1) as r', [await entityId()]);
  for (const m of list.rows) {
    if (m.debitLedger && m.creditLedger && m.voucherType) continue;
    await asUser(USERS.accA.id, 'select public.tally_mapping_set($1, $2, $3::jsonb, $4, $5) as r', [m.mappingId, m.rowVersion, JSON.stringify({
      debitLedger: m.debitLedger ?? 'Synthetic Bank A/c', creditLedger: m.creditLedger ?? 'Synthetic Customer Advances',
      voucherType: m.voucherType ?? (m.rowKind.startsWith('write_off') ? 'Journal' : 'Receipt') }), 'Synthetic: ledger names for the copy company test', randomUUID()]);
  }
}

test('3. write-offs: Accounts › Small balances cannot be opened by Accounts or the Manager, with the write-off switch On', async ({ browser }) => {
  const acc = await session(browser, 'accA', secrets);
  const mgr = await session(browser, 'manager', secrets);
  for (const [who, page] of [['Accounts', acc.page], ['Manager', mgr.page]] as const) {
    // Positive control: the person is signed in and a kept page opens, so "Page not found" below is the gate, not a broken session.
    await expectOpen(page, who === 'Accounts' ? '/app/accounts' : ROUTES.approvals);
    await expect(page.locator('nav[aria-label="Main"] a[href^="/app/accounts/small-balances"]'), `${who}: no Small balances menu link`).toHaveCount(0);
    for (const path of SMALL_BALANCES_PAGES) await expectNotFound(page, path);
  }
  await noServiceWorker(acc.page);
  await Promise.all([acc.ctx.close(), mgr.ctx.close()]);
});

test('4. Tally: Accounts › Tally, its mapping, file, left-out and match pages and the file downloads cannot be opened, with the Tally switches On', async ({ browser }) => {
  // A real Tally import file in the database (fixture through the database command the hidden screen used to call), so the
  // closed download below refuses an existing file, not only an unknown id.
  await fillMapping();
  const mapped = await freshDeal(`ACC3TL-${stamp}-1`);
  const v1 = await bookingWithTrip(mapped, 15, 18, 41);
  await approveBooking(mapped, v1.versionId);
  await partyWithTallyName(mapped, `Synthetic Tally Customer ${stamp}`);
  await verifiedCash(mapped, '250000', 41);
  const file = await asUser<{ exportId: string }>(USERS.accA.id,
    'select public.accounts_tally_file_create($1, $2::date, $3::date, $4::text[], $5::uuid[], $6, $7, $8) as r',
    [await entityId(), dayFromToday(0), dayFromToday(0), ['journal_entry'], null, false, null, randomUUID()]);
  const [made] = await q<{ format: string }>('select format from public.tally_exports where id = $1', [file.exportId]);
  expect(made?.format, 'the fixture file exists').toBe('xml');

  const acc = await session(browser, 'accA', secrets);
  await expectOpen(acc.page, '/app/accounts');
  const menu = acc.page.locator('nav[aria-label="Main"]');
  await expect(menu.locator('a[href^="/app/accounts/tally"]'), 'no Tally menu link').toHaveCount(0);
  await expect(menu.getByRole('link', { name: 'Tally', exact: true })).toHaveCount(0);
  // Issues batch 6 (contract section 9): Settings › Accounts (/app/admin/accounts) is open again; Tally mapping is not.
  for (const path of [ROUTES.tally, `/app/accounts/tally/exports/${file.exportId}/left-out`, `/app/accounts/tally/matches/${randomUUID()}`,
    '/app/admin/accounts/tally-mapping']) {
    await expectNotFound(acc.page, path);
  }
  // The downloads answer 404 and nothing is downloaded or audited as downloaded.
  const xml = await acc.page.request.get(`/app/accounts/tally/exports/${file.exportId}/xml`, { maxRedirects: 0 });
  expect(xml.status(), 'the XML download of an existing file answers not found').toBe(404);
  expect(await xml.text()).not.toContain('<TALLYREQUEST>');
  const csv = await acc.page.request.get(`/app/accounts/tally/exports/${file.exportId}/csv`, { maxRedirects: 0 });
  expect(csv.status(), 'the CSV download answers not found').toBe(404);
  expect((await q<{ n: number }>(`select count(*)::int as n from public.audit_events where action = 'accounts.tally_file.downloaded' and target_id = $1`,
    [file.exportId]))[0]!.n).toBe(0);
  await noServiceWorker(acc.page);
  await acc.ctx.close();
});

test('9. no outbound request except the app and the local Supabase (the CRM never contacts Tally)', () => {
  expect(allowedOutbound()).toEqual([]);
});
