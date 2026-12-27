import type { Metadata } from 'next';
import { SectionTabs } from '@/components/ui/section-tabs';
import { ACCOUNTS_CLAIMS_FILTERS, isAccountsSearchText, type AccountsClaimsFilter } from '@/modules/finance/contracts';
import { loadAccountsQueue, loadClaimsQueue, searchClaimsQueue } from '@/modules/finance/server/queries';
import { requireStaff } from '@/modules/identity/server/session';
import { B11NotInstalledView } from '@/views/b11/book-views';
import { AccountsClaimsListView } from '@/views/b11/accounts-claims';
import { FinanceNoAccessView, FinanceUnavailableView, UncheckedReceiptsList } from '@/views/finance-views';
import { financeRead } from '../finance-page-support';
import { accountsSectionViewer } from '../section-viewer';

// Declutter DC4: Customer payments (address unchanged).
export const metadata: Metadata = { title: 'Customer payments' };

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * Customer payments (declutter DC4; B1.1b accounts_payment_claims): the
 * payments Sales reported, for Accounts to check. Every `?filter=` value is
 * kept (To check = reported, Checked = linked, Money not found = closed,
 * All). On the first page of To check the page also lists the deals with a
 * receipt recorded but not checked yet, because the menu count of this page
 * counts them (claimsToProcess + receiptsToVerify). That list is a second
 * read (accounts_queue, awaiting_verification); if it fails, the page shows
 * the reported payments alone.
 *
 * QU5 (contract 4.5, 5.4): `?ref=` (2 to 60 characters) narrows the list to
 * Deal references containing the text (accounts_payment_claims_search). A
 * search reads no "Receipts left unchecked" list and ignores `after` (the
 * search has no pages); the filter tabs keep `ref`.
 */
export default async function AccountsClaimsPage({
  searchParams,
}: {
  searchParams: Promise<{ filter?: string | string[]; after?: string | string[]; ref?: string | string[] }>;
}) {
  const staff = await requireStaff();
  const sp = await searchParams;
  const raw = first(sp.filter);
  const filter: AccountsClaimsFilter = (ACCOUNTS_CLAIMS_FILTERS as readonly string[]).includes(raw ?? '') ? (raw as AccountsClaimsFilter) : 'reported';
  const typed = (first(sp.ref) ?? '').trim().slice(0, 60);
  const reference = isAccountsSearchText(typed) ? typed : '';
  const after = reference ? null : (first(sp.after) ?? null);
  const withUnchecked = !reference && filter === 'reported' && after === null;
  const [page, unchecked] = await Promise.all([
    financeRead(() => (reference ? searchClaimsQueue(staff, filter, reference) : loadClaimsQueue(staff, filter, after))),
    withUnchecked ? financeRead(() => loadAccountsQueue(staff, 'awaiting_verification', null)).catch(() => null) : Promise.resolve(null),
  ]);
  if (!page.ok) {
    if (page.code === 'not_authorized') return <FinanceNoAccessView area="accounts" />;
    return <FinanceUnavailableView code={page.code} title="Customer payments" />;
  }
  if (!page.value) return <B11NotInstalledView title="Customer payments" text="Customer payments are not available on this CRM yet." />;
  const refPart = reference ? `&ref=${encodeURIComponent(reference)}` : '';
  const hrefs = Object.fromEntries(ACCOUNTS_CLAIMS_FILTERS.map((f) => [f, `/app/accounts/claims?filter=${f}${refPart}`])) as Record<AccountsClaimsFilter, string>;
  const moreHref = !reference && page.value.nextAfter ? `/app/accounts/claims?filter=${filter}&after=${encodeURIComponent(page.value.nextAfter)}` : null;
  // Redesign R4 (D5): the section tab strip, with the menu's own flags (no new database read). It renders
  // nothing while the section has one tab. The view (src/views/b11/accounts-claims.tsx) is a frozen form file,
  // so the strip sits above its header.
  const viewer = await accountsSectionViewer(staff);
  return (
    <>
      <SectionTabs section="customer-payments" currentHref="/app/accounts/claims" viewer={viewer} />
      <AccountsClaimsListView
        page={page.value}
        filter={filter}
        hrefs={hrefs}
        moreHref={moreHref}
        search={{ value: reference, clearHref: `/app/accounts/claims?filter=${filter}` }}
        unchecked={unchecked?.ok ? <UncheckedReceiptsList items={unchecked.value.items} hasMore={unchecked.value.hasMore} /> : undefined}
      />
    </>
  );
}
