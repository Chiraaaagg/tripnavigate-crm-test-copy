/*
 * Bills screens (issues batch 6, contract 10.6 and 11.5; billing build plan
 * 3.2 to 3.4, prototype 72-billing.js as revised by bl-brief item 8): the
 * view-side shapes. They mirror agent B's reads key for key
 * (`customer-documents/server/official-refs-bills.ts` BillRow, BillsByDeal,
 * DealBillSummary; `server/official-refs.ts` OfficialRefs;
 * `server/pilot-check.ts` PilotCheck; `flight-split.ts` FlightSplits) so a
 * page passes B's loader output straight in. Written here instead of imported
 * because those modules carry zod schemas (CSP blocks eval in client
 * bundles) and `server-only` imports. Keys added by issues batch 6 and by the
 * billing reconcile are optional: a screen never breaks on a read that does
 * not send them yet, and never invents them.
 */

export type BillKind = 'invoice' | 'credit_note';
export type BillStatus = 'draft' | 'released' | 'replaced' | 'cancelled' | 'discarded';
export type BillCostState = 'known' | 'not_known' | 'not_shown';
export type OfficialResult = 'matched' | 'total_differs' | 'not_paired' | 'grouped_differently' | 'no_official' | 'total_not_typed';
export type BillViewer = 'accounts' | 'manager' | 'sales';

/** The official invoice result of a released bill (Accounts and the branch Manager only). */
export interface BillOfficial {
  result: OfficialResult;
  invoiceRefs: string[];
  differencePaise: string | null;
  daysWaiting: number | null;
}

/** One bill row (authz.bill_row_json). Money is whole paise as decimal strings. */
export interface BillRow {
  documentId: string;
  kind: BillKind;
  status: BillStatus;
  number: string | null;
  svcCode: string | null;
  forText: string | null;
  totalPaise: string;
  issueDate: string | null;
  creditsDocumentId: string | null;
  replacesDocumentId: string | null;
  /** Accounts only (null for others). */
  holdReasons: string[] | null;
  costState: BillCostState | null;
  costPaise: string | null;
  differencePaise: string | null;
  official: BillOfficial | null;
  /** Billing reconcile (build contract section 4). */
  billGroupId?: string | null;
  costChanged?: boolean;
  costCheckedAt?: string | null;
  /** The cost recorded when the bill was made (bill_row_json; Accounts and the branch Manager only). */
  recordedCostPaise?: string | null;
  /** Issues batch 6 (contract 7): the group's discounts in the bill's version, "0" when none. Staff screens only, never printed. */
  discountPaise?: string | null;
  /**
   * Issues batch 6 (contract 7, 7.3): whether the Deal's trip work is finished.
   * A date (YYYY-MM-DD or a timestamp) reads "Deal completed on 21 Dec"; true
   * without a date reads "Deal completed"; false reads "Waiting for the trip
   * work to finish".
   */
  dealCompleted?: boolean | string | null;
  /** Issues batch 6: when the Deal was completed (B's bill_row_json `dealCompletedAt`); null while waiting. */
  dealCompletedAt?: string | null;
  /** Automatic draft state (Accounts phase 3); batch 6 reports a ready draft that waits as 'ready' + waitingFor 'completed'. */
  autoState?: 'ready' | 'held' | null;
  waitingFor?: 'completed' | null;
}

/** A service that has no bill yet (reconcile `missing[]`, Accounts only). */
export interface BillMissing {
  billGroupId: string;
  svcCode: string;
  groupNo: number;
  forText: string;
  totalPaise: string | null;
  holds: string[];
}

/** One Deal on the Bills list (public.bills_by_deal item). */
export interface BillDealGroup {
  dealId: string;
  dealReference: string;
  branchId: string;
  branchName: string;
  viewer: 'accounts' | 'manager';
  billedPaise: string;
  receivedPaise: string;
  balancePaise: string;
  bills: BillRow[];
  missing?: BillMissing[];
}

export interface BillsByDealPage {
  items: BillDealGroup[];
  hasMore: boolean;
  nextAfter: string | null;
}

/** Quick views of the Bills list (the read's `show` plus batch 6's `ready`). */
export type BillShow = 'all' | 'not_paired' | 'no_cost' | 'held';

export interface BillsFilter {
  show?: Exclude<BillShow, 'all'>;
  /** Issues batch 6: Deal completed, draft ready ("Ready to release"). */
  ready?: true;
  q?: string;
  branchId?: string;
}

/** public.deal_bill_summary. */
export interface DealBillSummary {
  dealId: string;
  dealReference: string;
  viewer: BillViewer;
  bills: BillRow[];
  billedPaise: string;
  receivedPaise: string;
  balancePaise: string;
  plan: {
    basis: 'approved' | 'awaiting_review' | null;
    instalments: Array<{ seq: number; label: string; dueDate: string; amountPaise: string; paidPaise: string; state: 'paid' | 'part_paid' | 'not_paid' }>;
  };
  missing?: BillMissing[];
  /** Issues batch 6 (contract 7): see BillRow.dealCompleted and dealCompletedAt. */
  dealCompleted?: boolean | string | null;
  dealCompletedAt?: string | null;
}

/** The official invoice state of one bill (public.bill_official_refs). */
export interface OfficialRefsView {
  documentId: string;
  dealId: string;
  kind: BillKind;
  status: BillStatus;
  number: string | null;
  totalPaise: string;
  issueDate: string | null;
  viewer: 'accounts' | 'manager';
  canEdit: boolean;
  state: {
    result: OfficialResult | null;
    links: Array<{
      refId: string;
      tallyInvoiceId: string | null;
      invoiceRef: string;
      invoiceDate: string;
      officialTotalPaise: string | null;
      sourceNote: string | null;
      differenceReason: string | null;
      rowVersion: number;
      createdAt: string;
      createdByName: string | null;
    }>;
    noOfficial: { refId: string; reason: string; rowVersion: number; createdAt: string; createdByName: string | null } | null;
    officialTotalPaise: string | null;
    crmTotalPaise: string;
    differencePaise: string | null;
    reason: string | null;
    daysWaiting: number | null;
  } | null;
  history: Array<{
    refId: string;
    kind: string;
    invoiceRef: string | null;
    invoiceDate: string | null;
    reason: string | null;
    createdAt: string;
    createdByName: string | null;
    withdrawnAt: string | null;
    withdrawnByName: string | null;
    withdrawReason: string | null;
  }>;
}

/** The bill the panel shows: the bill row plus the frozen content the page read (B's loadDocument). */
export interface BillPanelDetail {
  bill: BillRow;
  dealId: string;
  dealReference: string;
  /** Row version for "Mark cost as checked" (Accounts only; null when the page could not read it). */
  rowVersion: number | null;
  /** Name on "Bill To" (the frozen content's billing name). */
  billToName: string | null;
  lines: Array<{ label: string; detail: string | null; amountPaise: string | null }>;
  /** Cost when the bill was made and now (reconcile: recordedCostPaise / costPaise). */
  recordedCostPaise?: string | null;
  /** A flight-only Deal: the bill total comes from the Flight desk's ticket total. */
  totalFromFlightDesk?: boolean;
}

/** One flight ticket confirmation that covers more than one flight bill (FlightSplits batch). */
export interface FlightSplitBatch {
  batchId: string;
  batchNo: number;
  confirmedAt: string;
  costPaise: string;
  customerTotalPaise: string | null;
  needsSplit: boolean;
  groups: Array<{
    billGroupId: string;
    groupNo: number;
    svcCode: string;
    forText: string;
    documentId: string | null;
    documentStatus: 'draft' | 'released' | null;
    sectors: Array<{ from: string; to: string; date: string | null }>;
  }>;
  split: { splitNo: number; savedAt: string; lines: Array<{ billGroupId: string; costPaise: string; customerTotalPaise: string | null }> } | null;
}

export interface FlightSplitsView {
  dealId: string;
  canEdit: boolean;
  batches: FlightSplitBatch[];
}

/** public.bill_pilot_check. Percentages arrive as text ("93.3") or null. */
export interface PilotCheckView {
  branchId: string;
  branchName: string;
  month: string;
  isPilotBranch: boolean;
  viewer: 'accounts' | 'manager';
  canEdit: boolean;
  counts: { total: number; matched: number; totalDiffers: number; notPaired: number; groupedDifferently: number; noOfficial: number; totalNotTyped: number };
  pairedPercent: string | null;
  matchedPercent: string | null;
  oneToOnePercent: string | null;
  rows: Array<{
    documentId: string;
    dealId: string;
    dealReference: string;
    kind: BillKind;
    number: string | null;
    svcCode: string | null;
    forText: string | null;
    totalPaise: string;
    issueDate: string | null;
    result: OfficialResult;
    officialRefs: Array<{ refId: string; invoiceRef: string; invoiceDate: string; officialTotalPaise: string | null }>;
    officialTotalPaise: string | null;
    differencePaise: string | null;
    reason: string | null;
    daysWaiting: number | null;
  }>;
  truncated: boolean;
  extras: Array<{ id: string; invoiceRef: string; invoiceDate: string; totalPaise: string; reasonCode: string; note: string | null; rowVersion: number; createdAt: string; createdByName: string | null }>;
}

/** Settings "Bills" view: the company's bill switches (read) and pilot branches (changed here). */
export interface BillSettingsEntity {
  entityId: string;
  entityName: string;
  /** null = not known (never shown as Off). */
  customerDocumentsEnabled: boolean | null;
  autoBillsEnabled: boolean | null;
  autoBillReleaseEnabled: boolean | null;
  /** null = not known. */
  billPilotBranchIds: string[] | null;
  branches: Array<{ id: string; name: string }>;
}
