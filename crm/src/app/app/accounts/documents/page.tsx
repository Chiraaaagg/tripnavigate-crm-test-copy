import type { Metadata } from 'next';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { readFlightSplits } from '@/modules/customer-documents/flight-split';
import { markCostCheckedAction } from '@/modules/customer-documents/server/actions';
import { saveFlightSplitAction } from '@/modules/customer-documents/server/flight-split-actions';
import { readOfficialRefs } from '@/modules/customer-documents/server/official-refs';
import { addOfficialRefAction, markNoOfficialAction, withdrawOfficialRefAction } from '@/modules/customer-documents/server/official-refs-actions';
import { assertBillsOpen } from '@/modules/customer-documents/server/bills-gate';
import { loadBillsByDeal } from '@/modules/customer-documents/server/official-refs-bills';
import { loadDocument } from '@/modules/customer-documents/server/queries';
import { requireStaff, type StaffContext } from '@/modules/identity/server/session';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { BillDrawer } from '@/views/customer-documents/bill-forms';
import { billName, BILLS_PATH, billsQuery, parseBillsFilter, readFilterOf } from '@/views/customer-documents/bill-labels';
import { BillPanelBody, type BillPanelActions } from '@/views/customer-documents/bill-panel';
import type { BillDealGroup, BillPanelDetail, BillRow, BillsByDealPage, FlightSplitsView, OfficialRefsView } from '@/views/customer-documents/bill-types';
import { BillsListView, BillsNoAccess } from '@/views/customer-documents/bills-list';
import { branchChoices, deskViewerOf } from '../records/desk-glue';

export const metadata: Metadata = { title: 'Bills' };

/**
 * Accounts › Bills (issues batch 6, contract 10.6; bl-brief item 8): the
 * Bills list replaces the Customer documents list at this address.
 * public.bills_by_deal decides who reads (Accounts of the company, the
 * branch Manager read only, null for everyone else: Purchase, Flight and
 * Visa never). `?doc=` opens one bill in the side panel; the panel's reads
 * (the frozen bill, its official invoices, the Deal's ticket splits) run
 * under the same staff session and fail closed. Older Customer documents
 * links (`preset=toCheck`, `toRelease=1`, `deal=`) still land on the right
 * view. Deal-level drafts and releases stay on the Deal page's Customer
 * documents card.
 */
const FOCUS = new Set(['official', 'cost', 'split', 'held']);

const PANEL_ACTIONS: BillPanelActions = {
  addOfficial: addOfficialRefAction as unknown as DecisionAction,
  markNoOfficial: markNoOfficialAction as unknown as DecisionAction,
  withdrawOfficial: withdrawOfficialRefAction as unknown as DecisionAction,
  markCostChecked: markCostCheckedAction as unknown as DecisionAction,
  saveFlightSplit: saveFlightSplitAction as unknown as DecisionAction,
};

export default async function BillsRoute({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const staff = await requireStaff();
  await assertBillsOpen(staff);
  const sp = await searchParams;
  const { filter, after, doc } = parseBillsFilter(sp);
  const focus = typeof sp.focus === 'string' && FOCUS.has(sp.focus) ? sp.focus : null;
  const read = await loadBillsByDeal(staff, readFilterOf(filter) as Parameters<typeof loadBillsByDeal>[1], after).catch(() => 'error' as const);
  if (read === null) return <BillsNoAccess />;
  const page: BillsByDealPage | 'error' = read;
  const mode = staff.memberships.some((m) => m.roleCode === 'accounts') ? 'accounts' : 'manager';
  const found = doc && page !== 'error' ? findBill(page.items, doc) : null;
  const panel = found ? await billPanel(staff, found.group, found.bill, mode, focus, `${BILLS_PATH}${billsQuery(filter, { after })}`) : null;
  return <BillsListView viewer={deskViewerOf(staff, mode)} filter={filter} after={after} page={page} branches={branchChoices(staff, mode)} openDoc={found ? doc : null} panel={panel} />;
}

function findBill(groups: BillDealGroup[], documentId: string): { group: BillDealGroup; bill: BillRow } | null {
  for (const group of groups) {
    const bill = group.bills.find((b) => b.documentId === documentId);
    if (bill) return { group, bill };
  }
  return null;
}

type ContentLike = {
  schema?: string;
  customer?: { billingName?: string | null } | null;
  lines?: Array<{ label?: string | null; detail?: string | null; amountPaise?: string | null }>;
};

async function billPanel(staff: StaffContext, group: BillDealGroup, bill: BillRow, mode: 'accounts' | 'manager', focus: string | null, closeHref: string) {
  const client = asRpcClient(staff.supabase);
  const released = bill.kind === 'invoice' && bill.status === 'released';
  const [docDetail, official, splits] = await Promise.all([
    loadDocument(staff, bill.documentId).catch(() => null),
    released ? readOfficialRefs(client, bill.documentId).catch(() => 'error' as const) : Promise.resolve(null),
    bill.svcCode === 'FLT' && mode === 'accounts' ? readFlightSplits(client, group.dealId).catch(() => null) : Promise.resolve(null),
  ]);
  const content = (docDetail?.content ?? null) as ContentLike | null;
  const extra = (docDetail ?? {}) as { recordedCostPaise?: string | null };
  // bills_by_deal sends the reconcile keys (bill_row_json); the document read is newer when both have them.
  const fromDoc = docDetail ? { billGroupId: docDetail.billGroupId ?? bill.billGroupId ?? null, costChanged: docDetail.costChanged ?? bill.costChanged, costCheckedAt: docDetail.costCheckedAt ?? bill.costCheckedAt ?? null } : {};
  const detail: BillPanelDetail = {
    bill: { ...bill, ...fromDoc },
    dealId: group.dealId,
    dealReference: group.dealReference,
    rowVersion: docDetail?.rowVersion ?? null,
    billToName: content?.customer?.billingName ?? null,
    lines: content?.schema === 'cdoc-2' ? (content.lines ?? []).map((l) => ({ label: l.label ?? '', detail: l.detail ?? null, amountPaise: l.amountPaise ?? null })) : [],
    recordedCostPaise: extra.recordedCostPaise ?? bill.recordedCostPaise ?? null,
  };
  const dealHref = mode === 'accounts' ? `/app/accounts/deals/${group.dealId}` : `/app/deals/${group.dealId}`;
  const printable = bill.status === 'released' || bill.status === 'replaced' || bill.status === 'cancelled';
  const officialView: OfficialRefsView | null | 'error' = official;
  const splitsView: FlightSplitsView | null = splits;
  return (
    <BillDrawer title={billName(bill)} description={`${group.dealReference} · ${group.branchName}`} closeHref={closeHref} focus={focus}>
      <BillPanelBody
        detail={detail}
        viewer={mode}
        official={officialView}
        splits={splitsView}
        otherBills={group.bills.filter((b) => b.documentId !== bill.documentId)}
        actions={mode === 'accounts' && group.viewer === 'accounts' ? PANEL_ACTIONS : null}
        printHref={printable ? `/app/deals/${group.dealId}/documents/${bill.documentId}` : null}
        dealHref={dealHref}
      />
    </BillDrawer>
  );
}
