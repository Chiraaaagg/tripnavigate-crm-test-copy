import type {
  BillDealGroup,
  BillPanelDetail,
  BillRow,
  BillSettingsEntity,
  DealBillSummary,
  FlightSplitsView,
  OfficialRefsView,
  PilotCheckView,
} from '@/views/customer-documents/bill-types';

/*
 * LOCAL DESIGN-REVIEW GALLERY ONLY: synthetic data for the issues batch 6
 * Bills states (b6-bills-*). Every Deal, bill number, official number, name
 * and amount is made up ("SYN-" references, "SYN/" official numbers); nothing
 * reaches a database. Amounts are whole paise as decimal strings.
 */

const id = (n: number) => `b6000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const BRANCH_JODHPUR = 'a0000011-0000-4000-8000-000000000011';
export const BRANCH_DELHI = 'a0000012-0000-4000-8000-000000000012';
export const DEAL_A = id(1);
export const DEAL_B = id(2);
export const DEAL_C = id(3);
export const DEAL_D = id(4);

const base = (o: Partial<BillRow> & Pick<BillRow, 'documentId' | 'number' | 'svcCode' | 'forText' | 'totalPaise'>): BillRow => ({
  kind: 'invoice',
  status: 'released',
  issueDate: '2026-12-18',
  creditsDocumentId: null,
  replacesDocumentId: null,
  holdReasons: null,
  costState: 'not_shown',
  costPaise: null,
  differencePaise: null,
  official: null,
  discountPaise: '0',
  dealCompleted: true,
  dealCompletedAt: '2026-12-21T06:30:00Z',
  ...o,
});

/* Deal A: package with a separately billed flight and visa; trip work finished. */
export const A_PKG = base({
  documentId: id(101),
  number: 'SYN101-PKG-INV-1',
  svcCode: 'PKG',
  forText: 'Package · Synthetic Coast 5N · 4 services',
  totalPaise: '35800000',
  discountPaise: '200000',
  official: { result: 'matched', invoiceRefs: ['SYN/2627/0214'], differencePaise: '0', daysWaiting: null },
});
export const A_FLT = base({
  documentId: id(102),
  number: 'SYN101-FLT-INV-1',
  svcCode: 'FLT',
  forText: 'Flights · AAA – BBB, BBB – AAA · 4 passengers',
  totalPaise: '9600000',
  costState: 'known',
  costPaise: '8846000',
  differencePaise: '754000',
  official: { result: 'not_paired', invoiceRefs: [], differencePaise: null, daysWaiting: 3 },
});
export const A_VIS = base({
  documentId: id(103),
  number: 'SYN101-VIS-INV-1',
  svcCode: 'VIS',
  forText: 'Visa · Synthetic Republic · 4 applicants',
  totalPaise: '1400000',
  costState: 'not_known',
  official: { result: 'total_differs', invoiceRefs: ['SYN/2627/0388'], differencePaise: '12000', daysWaiting: null },
});

/* Deal B: hotels, trip work finished, one draft ready to release and one hotel cost changed. */
export const B_HTL1 = base({
  documentId: id(201),
  number: 'SYN102-HTL-INV-1',
  svcCode: 'HTL',
  forText: 'Hotel 1 · Synthetic Lake Hotel · 2 nights',
  totalPaise: '2200000',
  costState: 'known',
  costPaise: '1860000',
  differencePaise: '340000',
  costChanged: true,
  official: { result: 'grouped_differently', invoiceRefs: ['SYN/2627/0087'], differencePaise: null, daysWaiting: null },
});
export const B_HTL2_READY = base({
  documentId: id(202),
  number: null,
  status: 'draft',
  issueDate: null,
  svcCode: 'HTL',
  forText: 'Hotel 2 · Synthetic Hill Resort · 2 nights',
  totalPaise: '2600000',
  autoState: 'ready',
  holdReasons: [],
  discountPaise: '150000',
});

/* Deal C: trip work not finished: a ready draft waits; a flight draft is held for the ticket split. */
export const C_PKG_WAIT = base({
  documentId: id(301),
  number: null,
  status: 'draft',
  issueDate: null,
  svcCode: 'PKG',
  forText: 'Package · Synthetic Hills 3N · 2 services',
  totalPaise: '4800000',
  autoState: 'ready',
  waitingFor: 'completed',
  holdReasons: [],
  dealCompleted: false,
  dealCompletedAt: null,
});
export const C_FLT1_HELD = base({
  documentId: id(302),
  number: null,
  status: 'draft',
  issueDate: null,
  svcCode: 'FLT',
  forText: 'Flights · CCC – DDD · 2 passengers',
  totalPaise: '1840000',
  autoState: 'held',
  holdReasons: ['flight_cost_split_needed'],
  billGroupId: id(901),
  dealCompleted: false,
  dealCompletedAt: null,
});
export const C_FLT2_HELD = base({
  documentId: id(303),
  number: null,
  status: 'draft',
  issueDate: null,
  svcCode: 'FLT',
  forText: 'Flights · DDD – CCC · 2 passengers',
  totalPaise: '1760000',
  autoState: 'held',
  holdReasons: ['flight_cost_split_needed', 'billing_not_verified'],
  billGroupId: id(902),
  dealCompleted: false,
  dealCompletedAt: null,
});

/* Deal D: a credit note against a cancelled flight bill. */
export const D_FLT_CANCELLED = base({
  documentId: id(401),
  number: 'SYN104-FLT-INV-1',
  status: 'cancelled',
  svcCode: 'FLT',
  forText: 'Flights · EEE – FFF · 2 passengers',
  totalPaise: '9600000',
  official: null,
});
export const D_CN = base({
  documentId: id(402),
  kind: 'credit_note',
  number: 'SYN104-FLT-CN-1',
  svcCode: 'FLT',
  forText: 'Credit Note against SYN104-FLT-INV-1',
  totalPaise: '9000000',
  creditsDocumentId: id(401),
  official: null,
});

const group = (dealId: string, ref: string, branchId: string, branchName: string, bills: BillRow[], money: [string, string, string], viewer: 'accounts' | 'manager' = 'accounts'): BillDealGroup => ({
  dealId,
  dealReference: ref,
  branchId,
  branchName,
  viewer,
  billedPaise: money[0],
  receivedPaise: money[1],
  balancePaise: money[2],
  bills,
});

export const GROUPS: BillDealGroup[] = [
  group(DEAL_A, 'SYN-JOD-101', BRANCH_JODHPUR, 'Jodhpur', [A_PKG, A_FLT, A_VIS], ['46800000', '20000000', '26800000']),
  group(DEAL_B, 'SYN-JOD-102', BRANCH_JODHPUR, 'Jodhpur', [B_HTL1, B_HTL2_READY], ['2200000', '2000000', '200000']),
  {
    ...group(DEAL_C, 'SYN-DEL-103', BRANCH_DELHI, 'Delhi', [C_PKG_WAIT, C_FLT1_HELD, C_FLT2_HELD], ['0', '3000000', '0']),
    missing: [{ billGroupId: id(903), svcCode: 'VIS', groupNo: 1, forText: 'Visa · Synthetic Kingdom · 2 applicants', totalPaise: '700000', holds: [] }],
  },
  group(DEAL_D, 'SYN-JOD-104', BRANCH_JODHPUR, 'Jodhpur', [D_FLT_CANCELLED, D_CN], ['600000', '600000', '0']),
];

export const READY_GROUPS: BillDealGroup[] = [group(DEAL_B, 'SYN-JOD-102', BRANCH_JODHPUR, 'Jodhpur', [B_HTL2_READY], ['2200000', '2000000', '200000'])];

/** The branch Manager: released, replaced and cancelled bills only, read only. */
export const MANAGER_GROUPS: BillDealGroup[] = GROUPS.filter((g) => g.branchId === BRANCH_JODHPUR).map((g) => ({
  ...g,
  viewer: 'manager' as const,
  missing: undefined,
  bills: g.bills.filter((b) => b.status !== 'draft').map((b) => ({ ...b, holdReasons: null })),
}));

const lines = (rows: Array<[string, string | null, string | null]>) => rows.map(([label, detail, amountPaise]) => ({ label, detail, amountPaise }));

export function panelDetail(bill: BillRow, g: BillDealGroup, extra: Partial<BillPanelDetail> = {}): BillPanelDetail {
  return {
    bill,
    dealId: g.dealId,
    dealReference: g.dealReference,
    rowVersion: 3,
    billToName: 'Synthetic Traveller Family',
    lines:
      bill.svcCode === 'FLT'
        ? lines([
            ['Synthetic Passenger 1', 'AAA – BBB, BBB – AAA · 26 Dec 2026 · PNR SYN7KD', null],
            ['Synthetic Passenger 2', 'AAA – BBB, BBB – AAA · 26 Dec 2026 · PNR SYN7KD', null],
          ])
        : bill.svcCode === 'HTL'
          ? lines([['Synthetic Lake Hotel', '18 Dec to 20 Dec 2026 · 2 nights · 1 room · breakfast', null]])
          : lines([['Holiday package · Synthetic Coast', null, bill.totalPaise]]),
    ...extra,
  };
}

export const OFFICIAL_NOT_PAIRED: OfficialRefsView = {
  documentId: A_FLT.documentId,
  dealId: DEAL_A,
  kind: 'invoice',
  status: 'released',
  number: A_FLT.number,
  totalPaise: A_FLT.totalPaise,
  issueDate: A_FLT.issueDate,
  viewer: 'accounts',
  canEdit: true,
  state: { result: 'not_paired', links: [], noOfficial: null, officialTotalPaise: null, crmTotalPaise: A_FLT.totalPaise, differencePaise: null, reason: null, daysWaiting: 3 },
  history: [],
};

export const OFFICIAL_MATCHED: OfficialRefsView = {
  ...OFFICIAL_NOT_PAIRED,
  documentId: A_PKG.documentId,
  number: A_PKG.number,
  totalPaise: A_PKG.totalPaise,
  state: {
    result: 'matched',
    links: [
      {
        refId: id(501),
        tallyInvoiceId: null,
        invoiceRef: 'SYN/2627/0214',
        invoiceDate: '2026-12-19',
        officialTotalPaise: A_PKG.totalPaise,
        sourceNote: null,
        differenceReason: null,
        rowVersion: 1,
        createdAt: '2026-12-19T10:50:00Z',
        createdByName: 'Synthetic Accounts 1',
      },
    ],
    noOfficial: null,
    officialTotalPaise: A_PKG.totalPaise,
    crmTotalPaise: A_PKG.totalPaise,
    differencePaise: '0',
    reason: null,
    daysWaiting: null,
  },
  history: [
    { refId: id(501), kind: 'linked', invoiceRef: 'SYN/2627/0214', invoiceDate: '2026-12-19', reason: null, createdAt: '2026-12-19T10:50:00Z', createdByName: 'Synthetic Accounts 1', withdrawnAt: null, withdrawnByName: null, withdrawReason: null },
    {
      refId: id(502),
      kind: 'linked',
      invoiceRef: 'SYN/2627/0201',
      invoiceDate: '2026-12-18',
      reason: null,
      createdAt: '2026-12-18T09:10:00Z',
      createdByName: 'Synthetic Accounts 1',
      withdrawnAt: '2026-12-19T10:45:00Z',
      withdrawnByName: 'Synthetic Accounts 1',
      withdrawReason: 'Typed the wrong official number (synthetic).',
    },
  ],
};

export const OFFICIAL_COST_CHANGED: OfficialRefsView = {
  ...OFFICIAL_MATCHED,
  documentId: B_HTL1.documentId,
  dealId: DEAL_B,
  number: B_HTL1.number,
  totalPaise: B_HTL1.totalPaise,
  state: { ...OFFICIAL_MATCHED.state!, result: 'grouped_differently', crmTotalPaise: B_HTL1.totalPaise, officialTotalPaise: '4800000', links: [{ ...OFFICIAL_MATCHED.state!.links[0]!, invoiceRef: 'SYN/2627/0087', officialTotalPaise: '4800000' }] },
  history: [],
};

export const SPLITS: FlightSplitsView = {
  dealId: DEAL_C,
  canEdit: true,
  batches: [
    {
      batchId: id(601),
      batchNo: 1,
      confirmedAt: '2026-12-16T08:30:00Z',
      costPaise: '3200000',
      customerTotalPaise: null,
      needsSplit: true,
      groups: [
        { billGroupId: id(901), groupNo: 1, svcCode: 'FLT', forText: 'Flights · CCC – DDD · 2 passengers', documentId: C_FLT1_HELD.documentId, documentStatus: 'draft', sectors: [{ from: 'CCC', to: 'DDD', date: '2026-12-28' }] },
        { billGroupId: id(902), groupNo: 2, svcCode: 'FLT', forText: 'Flights · DDD – CCC · 2 passengers', documentId: C_FLT2_HELD.documentId, documentStatus: 'draft', sectors: [{ from: 'DDD', to: 'CCC', date: '2027-01-02' }] },
      ],
      split: null,
    },
  ],
};

export const SUMMARY: DealBillSummary = {
  dealId: DEAL_A,
  dealReference: 'SYN-JOD-101',
  viewer: 'accounts',
  bills: [A_PKG, A_FLT, A_VIS],
  billedPaise: '46800000',
  receivedPaise: '20000000',
  balancePaise: '26800000',
  dealCompleted: true,
  dealCompletedAt: '2026-12-21T06:30:00Z',
  plan: {
    basis: 'approved',
    instalments: [
      { seq: 1, label: 'Advance', dueDate: '2026-12-01', amountPaise: '20000000', paidPaise: '20000000', state: 'paid' },
      { seq: 2, label: 'Balance', dueDate: '2026-12-24', amountPaise: '26800000', paidPaise: '0', state: 'not_paid' },
    ],
  },
};

export const SUMMARY_SALES: DealBillSummary = {
  ...SUMMARY,
  viewer: 'sales',
  bills: SUMMARY.bills.map((b) => ({ ...b, official: null, costState: null, costPaise: null, differencePaise: null, holdReasons: null, discountPaise: null })),
};

export const SUMMARY_WAITING: DealBillSummary = {
  ...SUMMARY,
  dealId: DEAL_C,
  dealReference: 'SYN-DEL-103',
  bills: [],
  billedPaise: '0',
  receivedPaise: '3000000',
  balancePaise: '0',
  dealCompleted: false,
  dealCompletedAt: null,
  plan: { basis: 'approved', instalments: [] },
  missing: [{ billGroupId: id(903), svcCode: 'VIS', groupNo: 1, forText: 'Visa · Synthetic Kingdom · 2 applicants', totalPaise: '700000', holds: [] }],
};

export const PILOT: PilotCheckView = {
  branchId: BRANCH_JODHPUR,
  branchName: 'Jodhpur',
  month: '2026-12',
  isPilotBranch: true,
  viewer: 'accounts',
  canEdit: true,
  counts: { total: 4, matched: 1, totalDiffers: 1, notPaired: 1, groupedDifferently: 1, noOfficial: 0, totalNotTyped: 0 },
  pairedPercent: '75.0',
  matchedPercent: '25.0',
  oneToOnePercent: '50.0',
  rows: [
    { documentId: A_PKG.documentId, dealId: DEAL_A, dealReference: 'SYN-JOD-101', kind: 'invoice', number: A_PKG.number, svcCode: 'PKG', forText: A_PKG.forText, totalPaise: A_PKG.totalPaise, issueDate: '2026-12-18', result: 'matched', officialRefs: [{ refId: id(501), invoiceRef: 'SYN/2627/0214', invoiceDate: '2026-12-19', officialTotalPaise: A_PKG.totalPaise }], officialTotalPaise: A_PKG.totalPaise, differencePaise: '0', reason: null, daysWaiting: null },
    { documentId: A_FLT.documentId, dealId: DEAL_A, dealReference: 'SYN-JOD-101', kind: 'invoice', number: A_FLT.number, svcCode: 'FLT', forText: A_FLT.forText, totalPaise: A_FLT.totalPaise, issueDate: '2026-12-18', result: 'not_paired', officialRefs: [], officialTotalPaise: null, differencePaise: null, reason: null, daysWaiting: 3 },
    { documentId: A_VIS.documentId, dealId: DEAL_A, dealReference: 'SYN-JOD-101', kind: 'invoice', number: A_VIS.number, svcCode: 'VIS', forText: A_VIS.forText, totalPaise: A_VIS.totalPaise, issueDate: '2026-12-18', result: 'total_differs', officialRefs: [{ refId: id(503), invoiceRef: 'SYN/2627/0388', invoiceDate: '2026-12-19', officialTotalPaise: '1412000' }], officialTotalPaise: '1412000', differencePaise: '12000', reason: 'The billing tool added a ₹120 service charge (synthetic).', daysWaiting: null },
    { documentId: B_HTL1.documentId, dealId: DEAL_B, dealReference: 'SYN-JOD-102', kind: 'invoice', number: B_HTL1.number, svcCode: 'HTL', forText: B_HTL1.forText, totalPaise: B_HTL1.totalPaise, issueDate: '2026-12-18', result: 'grouped_differently', officialRefs: [{ refId: id(504), invoiceRef: 'SYN/2627/0087', invoiceDate: '2026-12-19', officialTotalPaise: '4800000' }], officialTotalPaise: '4800000', differencePaise: null, reason: null, daysWaiting: null },
  ],
  truncated: false,
  extras: [{ id: id(701), invoiceRef: 'SYN/2627/0033', invoiceDate: '2026-12-12', totalPaise: '286000', reasonCode: 'other_service', note: 'Rail tickets for a walk-in customer (synthetic).', rowVersion: 1, createdAt: '2026-12-12T12:35:00Z', createdByName: 'Synthetic Accounts 1' }],
};

export const PILOT_EMPTY: PilotCheckView = {
  ...PILOT,
  month: '2026-11',
  counts: { total: 0, matched: 0, totalDiffers: 0, notPaired: 0, groupedDifferently: 0, noOfficial: 0, totalNotTyped: 0 },
  pairedPercent: null,
  matchedPercent: null,
  oneToOnePercent: null,
  rows: [],
  extras: [],
};

export const PILOT_MANAGER: PilotCheckView = { ...PILOT, viewer: 'manager', canEdit: false };

export const PILOT_MONTHS = [
  { value: '2026-12', label: 'December 2026' },
  { value: '2026-11', label: 'November 2026' },
  { value: '2026-10', label: 'October 2026' },
];

export const SETTINGS_ENTITY: BillSettingsEntity = {
  entityId: 'e0000001-0000-4000-8000-000000000001',
  entityName: 'Synthetic Holidays Pvt Ltd',
  customerDocumentsEnabled: true,
  autoBillsEnabled: true,
  autoBillReleaseEnabled: true,
  billPilotBranchIds: [BRANCH_JODHPUR],
  branches: [
    { id: BRANCH_JODHPUR, name: 'Jodhpur' },
    { id: BRANCH_DELHI, name: 'Delhi' },
    { id: 'a0000013-0000-4000-8000-000000000013', name: 'Ahmedabad' },
  ],
};

export const SETTINGS_UNKNOWN: BillSettingsEntity = { ...SETTINGS_ENTITY, customerDocumentsEnabled: null, autoBillsEnabled: null, autoBillReleaseEnabled: null, billPilotBranchIds: null };
