import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import {
  HOTEL, REASON, SUPER, USERS, type UserKey, approveBooking, asUser, configured, confirmedBooking, entityId, freshDeal, noServiceWorker, outbound, prepareUsers, q,
  releaseDoc, restoreSwitches, saveSwitches, session, stamp, switchesOn, verifiedCash,
} from './acc2-real-support';

/**
 * Accounts Phase 2 test plan 12.4 journey 1 "Document release end to end",
 * declutter form (build contract sections 2 and 8), as reopened by issues
 * batch 6 (contract section 9): Customer documents were a closed area in
 * release 1 and come back as Accounts › Bills. The Accounts deal page's
 * Documents tab still holds the receipt proof files and the traveller ID
 * proofs (DC4); the old Customer documents card and its draft buttons stay
 * gone.
 *
 * The journey proves, with the per-entity customer documents switch On for
 * the run:
 *
 *   - the Documents tab of the Accounts deal page opens, shows the receipt
 *     proof files, and has no "Customer documents" card or draft button;
 *   - Accounts and the branch Manager get the "Bills" menu link (never a
 *     "Customer documents" one) and /app/accounts/documents opens for both
 *     (no "Page not found", never sign-in); with customer documents switched
 *     Off for the company the link goes and the address answers "Page not
 *     found" again, as before batch 6;
 *   - Purchase still cannot download a released Advance Invoice made through
 *     the database commands (fixture steps) through
 *     /app/deals/[id]/documents/[documentId]/pdf (404, no redirect), and no
 *     download audit row is written.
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

/** Declutter (contract section 2): a closed address shows the "Page not found" screen and never sends to sign-in. */
async function expectNotFound(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByText('Page not found', { exact: true }), path).toBeVisible();
  await expect(page, path).not.toHaveURL(/\/sign-in/);
}

/** Issues batch 6: the reopened address opens (no "Page not found") and never sends to sign-in. */
async function expectOpens(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByText('Page not found', { exact: true }), path).toHaveCount(0);
  await expect(page, path).not.toHaveURL(/\/sign-in/);
}

test('1. Bills opens for Accounts and the Manager; the Documents tab holds the receipt proofs and, while Bills is open, the Customer documents card', async ({ browser }) => {
  const ref = `ACC2DOC-${stamp}`;
  const dealId = await freshDeal(ref);
  const v = await confirmedBooking(dealId, [['hotel', HOTEL]], 1);
  await approveBooking(dealId, v.versionId);
  const rec = await verifiedCash(dealId, '500000', 1);
  const [docsOn] = await q<{ on: boolean }>('select customer_documents_enabled as "on" from public.accounts_settings where legal_entity_id = $1',
    [await entityId()]);
  expect(docsOn?.on, 'the customer documents switch is On for the run').toBe(true);

  // Fixture steps: a released Advance Invoice through the database commands.
  const draft = await asUser<{ documentId: string }>(USERS.accA.id, 'select public.customer_document_draft_create($1, $2, $3::jsonb, $4) as r',
    [dealId, 'advance_invoice', JSON.stringify({ receiptId: rec.id }), randomUUID()]);
  expect((await releaseDoc(draft.documentId)).number).toBe(`${ref}-ADV-1`);

  // Accounts: the Documents tab opens (positive control) with the receipt proof files. Issues batch 6 (lead decision,
  // 17 December 2026): while Bills is open and customer documents is On, the tab also holds the Customer documents
  // card (manual release); the receipt that already has its Advance Invoice offers no second draft.
  const acc = await session(browser, 'accA', secrets);
  await acc.page.goto(`/app/accounts/deals/${dealId}?tab=documents`);
  await expect(acc.page.locator('[data-slot="accounts-deal-tab"]')).toHaveAttribute('data-tab', 'documents');
  await expect(acc.page.getByRole('heading', { name: 'Receipt proof files' })).toBeVisible();
  await expect(acc.page.getByRole('heading', { name: 'Customer documents' })).toBeVisible();
  await expect(acc.page.getByRole('button', { name: /^(Create|Make) draft Advance Invoice/ })).toHaveCount(0);
  const accMenu = acc.page.locator('nav[aria-label="Main"]');
  await expect(accMenu.getByRole('link', { name: /^Bills(,|$)/ })).toHaveAttribute('href', '/app/accounts/documents');
  await expect(accMenu.getByRole('link', { name: /^Customer documents(,|$)/ })).toHaveCount(0);
  await expectOpens(acc.page, '/app/accounts/documents');
  await noServiceWorker(acc.page);
  await acc.ctx.close();

  // The branch Manager: the "Bills" link (read only) and the list opens.
  const mgr = await session(browser, 'manager', secrets);
  await expect(mgr.page.locator('nav[aria-label="Main"]').getByRole('link', { name: /^Bills(,|$)/ })).toHaveAttribute('href', '/app/accounts/documents');
  await expectOpens(mgr.page, '/app/accounts/documents');
  await mgr.ctx.close();

  // Issues batch 6 (lead decision, 17 December 2026): with customer documents Off for the company, Bills is closed
  // again for both (no menu link, "Page not found"), exactly as before batch 6. Switched back On for the rest of the
  // run; afterAll restores the saved value.
  const e = await entityId();
  await asUser(SUPER, 'select public.admin_set_customer_documents_enabled($1, $2, $3) as r', [e, false, REASON]);
  try {
    for (const key of ['accA', 'manager'] as const) {
      const s = await session(browser, key, secrets);
      await s.page.goto('/app');
      await expect(s.page.locator('nav[aria-label="Main"] a[href^="/app/accounts/documents"]'), key).toHaveCount(0);
      await expectNotFound(s.page, '/app/accounts/documents');
      await expectNotFound(s.page, '/app/accounts/documents/pilot');
      if (key === 'accA') {
        // The Deal's Documents tab keeps the receipt proofs; the Customer documents card goes with Bills.
        await s.page.goto(`/app/accounts/deals/${dealId}?tab=documents`);
        await expect(s.page.getByRole('heading', { name: 'Receipt proof files' })).toBeVisible();
        await expect(s.page.getByRole('heading', { name: 'Customer documents' })).toHaveCount(0);
      }
      await s.ctx.close();
    }
  } finally {
    await asUser(SUPER, 'select public.admin_set_customer_documents_enabled($1, $2, $3) as r', [e, true, REASON]);
  }

  // Purchase never downloads a customer document: the PDF route answers not found (contract 6.8, B10).
  const pur = await session(browser, 'purchase', secrets);
  const res = await pur.page.request.get(`/app/deals/${dealId}/documents/${draft.documentId}/pdf`, { maxRedirects: 0 });
  expect(res.status(), 'purchase: the document PDF answers not found').toBe(404);
  expect(res.headers()['content-type'] ?? '').not.toContain('application/pdf');
  await pur.ctx.close();
  const downloads = await q<{ n: number }>(`select count(*)::int as n from public.audit_events where action = 'accounts.customer_document.downloaded'
    and target_id = $1`, [draft.documentId]);
  expect(downloads[0]!.n).toBe(0);
});

test('5. no outbound request to any other host during the run', () => {
  expect(outbound).toEqual([]);
});
