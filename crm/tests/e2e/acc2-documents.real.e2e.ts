import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import {
  HOTEL, USERS, type UserKey, approveBooking, asUser, configured, confirmedBooking, entityId, freshDeal, noServiceWorker, outbound, prepareUsers, q,
  releaseDoc, restoreSwitches, saveSwitches, session, stamp, switchesOn, verifiedCash,
} from './acc2-real-support';

/**
 * Accounts Phase 2 test plan 12.4 journey 1 "Document release end to end",
 * declutter form (build contract sections 2 and 8). Customer documents are a
 * closed area in release 1 (owner, 3 December 2026; they return with the
 * Billing release): Accounts › Customer documents and the old document PDF
 * route answer "not found", and the Accounts deal page's Documents tab holds
 * only the receipt proof files and the traveller ID proofs (DC4).
 *
 * Before the change this journey drafted and released an Advance Invoice and
 * an Invoice on screen, downloaded the PDF made by the local render worker and
 * replaced a released Invoice; none of those screens can be opened now. The
 * journey proves, with the per-entity customer documents switch On for the
 * run (so the closed area wins over the switch):
 *
 *   - the Documents tab of the Accounts deal page opens, shows the receipt
 *     proof files, and has no "Customer documents" card or draft button;
 *   - no Customer documents menu link; /app/accounts/documents shows
 *     "Page not found" for Accounts and the branch Manager (never sign-in);
 *   - a released Advance Invoice made through the database commands (fixture
 *     steps; the commands stay for the Billing release) cannot be downloaded
 *     through /app/deals/[id]/documents/[documentId]/pdf by the Sales owner,
 *     the Manager or Purchase (404, no redirect), and no download audit row
 *     is written.
 *
 * The old document rules stay covered by tests/db/acc2-documents.test.ts,
 * tests/db/acc2b-documents.test.ts and tests/db/acc2c-credit-notes.test.ts.
 * Item 5: no outbound request, no service worker.
 */

test.describe.configure({ mode: 'serial' });
test.skip(!configured, 'needs the real local stack (TEST_DATABASE_URL, Supabase URL and keys)');

let secrets: Record<UserKey, string>;
test.beforeAll(async () => {
  await saveSwitches();
  secrets = await prepareUsers();
  await switchesOn();
});
test.afterAll(async () => {
  await restoreSwitches();
});

/** Declutter (contract section 2): a hidden address shows the "Page not found" screen and never sends to sign-in. */
async function expectNotFound(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
  await expect(page, path).not.toHaveURL(/\/sign-in/);
}

test('1. customer documents cannot be opened; the Documents tab holds the receipt proofs, not customer documents', async ({ browser }) => {
  const ref = `ACC2DOC-${stamp}`;
  const dealId = await freshDeal(ref);
  const v = await confirmedBooking(dealId, [['hotel', HOTEL]], 1);
  await approveBooking(dealId, v.versionId);
  const rec = await verifiedCash(dealId, '500000', 1);
  const [docsOn] = await q<{ on: boolean }>('select customer_documents_enabled as "on" from public.accounts_settings where legal_entity_id = $1',
    [await entityId()]);
  expect(docsOn?.on, 'the customer documents switch is On for the run, so the closed area must win over it').toBe(true);

  // Fixture steps: a released Advance Invoice through the database commands (kept for the Billing release).
  const draft = await asUser<{ documentId: string }>(USERS.accA.id, 'select public.customer_document_draft_create($1, $2, $3::jsonb, $4) as r',
    [dealId, 'advance_invoice', JSON.stringify({ receiptId: rec.id }), randomUUID()]);
  expect((await releaseDoc(draft.documentId)).number).toBe(`${ref}-ADV-1`);

  // Accounts: the Documents tab opens (positive control) with the receipt proof files, and no customer documents.
  const acc = await session(browser, 'accA', secrets);
  await acc.page.goto(`/app/accounts/deals/${dealId}?tab=documents`);
  await expect(acc.page.locator('[data-slot="accounts-deal-tab"]')).toHaveAttribute('data-tab', 'documents');
  await expect(acc.page.getByRole('heading', { name: 'Receipt proof files' })).toBeVisible();
  await expect(acc.page.getByRole('heading', { name: 'Customer documents' })).toHaveCount(0);
  await expect(acc.page.getByRole('button', { name: /^Create draft Advance Invoice/ })).toHaveCount(0);
  await expect(acc.page.locator('main')).not.toContainText(`${ref}-ADV-1`);
  await expect(acc.page.locator('nav[aria-label="Main"] a[href^="/app/accounts/documents"]')).toHaveCount(0);
  await expectNotFound(acc.page, '/app/accounts/documents');
  await noServiceWorker(acc.page);
  await acc.ctx.close();

  // The branch Manager: no menu link and the list cannot be opened either.
  const mgr = await session(browser, 'manager', secrets);
  await expect(mgr.page.locator('nav[aria-label="Main"] a[href^="/app/accounts/documents"]')).toHaveCount(0);
  await expectNotFound(mgr.page, '/app/accounts/documents');
  await mgr.ctx.close();

  // The released document's PDF route is closed for every role that could download it before, and for Purchase.
  for (const key of ['sales', 'manager', 'purchase'] as const) {
    const s = await session(browser, key, secrets);
    const res = await s.page.request.get(`/app/deals/${dealId}/documents/${draft.documentId}/pdf`, { maxRedirects: 0 });
    expect(res.status(), `${key}: the document PDF answers not found`).toBe(404);
    expect(res.headers()['content-type'] ?? '', key).not.toContain('application/pdf');
    await s.ctx.close();
  }
  const downloads = await q<{ n: number }>(`select count(*)::int as n from public.audit_events where action = 'accounts.customer_document.downloaded'
    and target_id = $1`, [draft.documentId]);
  expect(downloads[0]!.n).toBe(0);
});

test('5. no outbound request to any other host during the run', () => {
  expect(outbound).toEqual([]);
});
