import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { toDealDocumentViews } from '@/modules/deals/documents';
import type { DealDetail } from '@/modules/deals/dto';
import {
  buildDealMoney,
  buildDealWorkspace,
  canListDealMoney,
  dealHistoryGroups,
  toDealCheckedReceipts,
  type DealWorkspaceInput,
} from '@/modules/deals/workspace';
import type { BookNowView, DealServicesView, ServiceItemView } from '@/modules/fulfilment/contracts';
import { DealServicesCard, serviceWithOwnerText } from '@/views/deal-services-view';
import { nextSentence } from '@/views/deal-workspace/header';
import { DEAL_REVIEW_WORD } from '@/views/deal-workspace/history';
import { DealMoneyTab } from '@/views/deal-workspace/money';
import { DealOverviewTab } from '@/views/deal-workspace/overview';

/*
 * Declutter DC1 (3 December 2026), Deal page (agent S2): the Deal header,
 * Overview, Money, Services and Documents after the declutter. Synthetic data
 * only. Covered here: an accepted quotation reads "Not started"; "Next:" names
 * nobody and reads as a sentence; one Overview "Bitrix" row; Money is Booking,
 * Payments (open reports only) and the receipts checked by Accounts; Money is
 * never listed or read for a desk-only or price-withheld viewer; package
 * approval words; retired document kinds are dropped; no Quotations history.
 */

const DEAL_ID = '00000000-0000-4000-8000-0000000000c1';

const salesDeal: DealDetail = {
  id: DEAL_ID,
  reference: 'BX-9501',
  title: 'Synthetic couple, Kerala',
  branchName: 'Jodhpur',
  relation: 'owner',
  createdOn: '2026-11-20',
  ownerName: null,
  assignments: [{ kind: 'purchase', isYou: false }],
  commercial: { visible: true, currency: 'INR', sellingTotal: '₹2,00,000.00', estimatedMargin: '₹20,000.00' },
  source: { system: 'bitrix', sourceDealId: '9501', stageId: 'C1:WON', lastSyncedAt: '2026-11-20T10:00:00Z', lastVerifiedAt: '2026-11-21T10:00:00Z', stale: false },
};
const withheldDeal: DealDetail = { ...salesDeal, relation: 'scope', commercial: { visible: false }, commercialAbsence: 'withheld' };

const claim = (claimId: string, displayStatus: string, amountPaise: string) => ({
  claimId, displayStatus, amountPaise, mode: 'upi', paidOn: '2026-11-25', reportedAt: `2026-11-25T0${claimId.length}:00:00Z`,
});

function view(over: Partial<BookNowView> = {}): BookNowView {
  return {
    dealId: DEAL_ID,
    stage: { stageId: 'C1:WON', label: null, isTriggerStage: true },
    dealNotActive: false,
    serviceItemsEnabled: true,
    canEdit: true,
    canOpenRevision: false,
    accountsReview: null,
    checklist: [],
    items: [],
    progress: { total: 0, byState: { planned: 0, notStarted: 0, inProgress: 0, supplierConfirmed: 0 }, fulfilled: false, staleCount: 0, needs: [] },
    version: null,
    commercials: { listPricePaise: null, discountPaise: null, sellingTotalPaise: '20000000' },
    plan: [{ label: 'Advance', amountPaise: '5000000', dueDate: '2026-12-01' }],
    claims: {
      dealId: DEAL_ID, sellingTotalPaise: '20000000', reportedPaise: '3000000', confirmedPaise: '5000000', balancePaise: '15000000',
      canReport: true, reportBlock: null, destinations: [],
      claims: [claim('c1', 'reported', '1000000'), claim('c22', 'pending_clearance', '2000000'), claim('c333', 'rejected', '700000'), claim('c4444', 'bounced', '800000'), claim('c55555', 'verified', '5000000')],
    },
    ...over,
  } as unknown as BookNowView;
}

function ws(over: Partial<DealWorkspaceInput> = {}) {
  return buildDealWorkspace({
    dealId: DEAL_ID,
    deal: salesDeal,
    tab: undefined,
    book: { state: 'ok', view: view() },
    legacyBooking: { ok: true, exists: false },
    services: { ok: true, view: null },
    leadLink: null,
    ...over,
  });
}

const RECEIPT_ROW = { id: 'r1', receiptNo: 'RCPT-2026-0901', amountPaise: '5000000', mode: 'bank_transfer', receivedOn: '2026-11-26', status: 'verified' };

describe('DC1 Deal header', () => {
  it('a Deal whose only progress is an accepted quotation reads "Not started" with "Start booking" (no quotation state)', () => {
    const h = ws({ book: { state: 'ok', view: view({ version: null }) } }).header;
    expect(h.status?.word).toBe('Not started');
    expect(h.primary).toEqual({ kind: 'start_booking', label: 'Start booking' });
    expect(JSON.stringify(h)).not.toMatch(/quotation/i);
  });

  it('"Next:" names nobody (no actor), and the header carries no stage, lead link or money', () => {
    const h = ws().header;
    expect(h.next).not.toHaveProperty('actor');
    expect(h).not.toHaveProperty('stage');
    expect(h).not.toHaveProperty('leadLink');
    expect(JSON.stringify(h)).not.toMatch(/₹|Paise/);
  });

  it('nextSentence: capital first letter and one final full stop', () => {
    expect(nextSentence('waiting for Purchase to arrange the services')).toBe('Waiting for Purchase to arrange the services.');
    expect(nextSentence('Nothing waiting.')).toBe('Nothing waiting.');
    expect(nextSentence('  start the booking ')).toBe('Start the booking.');
    expect(nextSentence('')).toBe('');
  });
});

describe('DC1 Deal Overview', () => {
  it('one Bitrix row: Deal number, stage and "from lead" (underlined link); no branch, created date or relation', () => {
    const leadLink = { href: '/app/leads/l1', reference: 'BXL-7001' };
    const overview = ws({ tab: 'overview', leadLink }).overview!;
    expect(overview.bitrix).toEqual({ sourceDealId: '9501', stage: { code: 'C1:WON', name: null, labelState: 'switched_off' } });
    expect(overview.leadLink).toEqual(leadLink);
    for (const key of ['branchName', 'createdOn', 'relation']) expect(overview).not.toHaveProperty(key);
    const html = renderToStaticMarkup(createElement(DealOverviewTab, { overview }));
    expect(html).toContain('data-slot="overview-bitrix"');
    expect(html).toContain('Deal #9501');
    expect(html).toContain('Stage not recognised (Bitrix code C1:WON)');
    const link = html.match(/<a [^>]*>BXL-7001<\/a>/)?.[0] ?? '';
    expect(link).toContain('href="/app/leads/l1"');
    // Not colour alone (WCAG 1.4.1): the link is underlined.
    expect(link).toMatch(/class="[^"]*\bunderline\b/);
    expect(html).not.toMatch(/<details|Why you can see|Last checked with Bitrix|Jodhpur/);
  });

  it('a test record names itself in the Source row; Team keeps kind words, never staff names', () => {
    const overview = ws({ tab: 'overview', deal: { ...salesDeal, source: undefined, assignments: [{ kind: 'purchase', isYou: false }] } }).overview!;
    const html = renderToStaticMarkup(createElement(DealOverviewTab, { overview }));
    expect(html).toContain('Test record (not from Bitrix)');
    expect(html).toContain('a colleague');
  });
});

describe('DC1 Money tab', () => {
  it('Booking and Payments: open reports only (reported, recorded, pending clearance); rejected and bounced stay in History', () => {
    const money = buildDealMoney(salesDeal, view())!;
    expect(money).not.toHaveProperty('dealValue');
    expect(money).not.toHaveProperty('versionTotals');
    expect(money.booking).toEqual({ finalSellingTotal: '₹2,00,000.00', plan: [{ label: 'Advance', amount: '₹50,000.00', dueDate: '2026-12-01' }] });
    expect(money.claims?.reported).toBe('₹30,000.00');
    expect(money.claims?.reportedIsZero).toBe(false);
    expect(money.claims?.open.map((c) => [c.claimId, c.status])).toEqual([
      ['c1', 'reported'],
      ['c22', 'pending_clearance'],
    ]);
    const zero = buildDealMoney(salesDeal, view({ claims: { ...view().claims!, reportedPaise: '0', claims: [] } }))!;
    expect(zero.claims?.reportedIsZero).toBe(true);
    const html = renderToStaticMarkup(createElement(DealMoneyTab, { money: zero }));
    expect(html).not.toContain('Reported, not checked yet');
    expect(html).not.toContain('Reported, waiting for Accounts');
  });

  it('receipts parser: exactly the allowlisted keys, the amount formatted from paise; anything malformed is "error", never empty', () => {
    expect(toDealCheckedReceipts([{ ...RECEIPT_ROW, proofPath: 'secret/file.pdf', accountName: 'Synthetic Bank' }])).toEqual([
      { id: 'r1', receiptNo: 'RCPT-2026-0901', amount: '₹50,000.00', mode: 'bank_transfer', receivedOn: '2026-11-26', status: 'verified' },
    ]);
    expect(toDealCheckedReceipts([])).toEqual([]);
    for (const bad of [null, {}, [{ ...RECEIPT_ROW, amountPaise: '12.5' }], [{ ...RECEIPT_ROW, status: 'reported' }], [{ ...RECEIPT_ROW, mode: 'card' }], [{ ...RECEIPT_ROW, receivedOn: '26/11/2026' }]]) {
      expect(toDealCheckedReceipts(bad), JSON.stringify(bad)).toBe('error');
    }
  });

  it('receipts render with words (sr-only status), an honest empty line, and a could-not-load line in a status', () => {
    const list = renderToStaticMarkup(createElement(DealMoneyTab, { money: { receipts: toDealCheckedReceipts([RECEIPT_ROW]) } }));
    expect(list).toContain('Receipts checked by Accounts');
    expect(list).toContain('RCPT-2026-0901');
    expect(list).toContain('Bank transfer');
    expect(list).toContain('<span class="sr-only">Receipt status: </span>Checked by Accounts');
    expect(list).not.toMatch(/proof|secret|Synthetic Bank/i);
    const failed = renderToStaticMarkup(createElement(DealMoneyTab, { money: { booking: { finalSellingTotal: '₹1.00', plan: null }, receipts: 'error' } }));
    expect(failed).toMatch(/<p [^>]*role="status"[^>]*>Receipts could not be loaded\. Nothing was changed\. Reload the page to try again\.<\/p>/);
    expect(failed).not.toContain('No receipt checked by Accounts yet.');
    const empty = renderToStaticMarkup(createElement(DealMoneyTab, { money: { booking: { finalSellingTotal: '₹1.00', plan: null }, receipts: [] } }));
    expect(empty).toContain('No receipt checked by Accounts yet.');
    expect(renderToStaticMarkup(createElement(DealMoneyTab, { money: {} }))).toContain('No selling total yet. It shows here once the booking has a price.');
  });

  it('Money is never listed for a desk-only viewer or a viewer without the price, so no receipts model is built', () => {
    for (const roles of [['purchase'], ['flight'], ['visa'], ['flight', 'visa']]) expect(canListDealMoney(salesDeal, roles), roles.join('+')).toBe(false);
    for (const roles of [['manager'], ['accounts'], ['sales']]) expect(canListDealMoney(withheldDeal, roles), roles.join('+')).toBe(false);
    expect(canListDealMoney(salesDeal, ['sales'])).toBe(true);
    expect(canListDealMoney(salesDeal, ['sales', 'purchase'])).toBe(true);
    // Even if a receipts reply reached the builder, a withheld viewer gets no Money model at all.
    expect(buildDealMoney(withheldDeal, view(), toDealCheckedReceipts([RECEIPT_ROW]))).toBeUndefined();
    const desk = ws({ deal: withheldDeal, tab: 'money', moneyListed: false, receipts: toDealCheckedReceipts([RECEIPT_ROW]) });
    expect(desk.current).not.toBe('money');
    expect(desk.tabs.map((t) => t.tab)).not.toContain('money');
    expect(JSON.stringify(desk)).not.toMatch(/RCPT|receipt|₹/i);
  });
});

describe('DC1 Services and tasks', () => {
  const item = (over: Partial<ServiceItemView>): ServiceItemView =>
    ({
      itemId: 'i1', itemNo: 1, serviceType: 'hotel', department: 'purchase', state: 'active', title: 'Synthetic houseboat, Alleppey',
      facts: {}, purchaseBudgetPaise: '4000000', factsHash: 'h', nextStep: 'take_task',
      task: { taskId: 't1', status: 'in_progress', assigneeName: 'Synthetic Purchase Jodhpur', assignedToYou: false, supplierConfirmedAt: null },
      ...over,
    }) as ServiceItemView;
  const services = (items: ServiceItemView[]): DealServicesView =>
    ({
      dealId: DEAL_ID,
      version: { versionId: 'v1', versionNo: 1, status: 'confirmed', rowVersion: 1, contentHash: 'h', serviceType: 'package' },
      items,
      progress: { total: items.length, byState: { planned: 0, notStarted: 0, inProgress: items.length, supplierConfirmed: 0 }, fulfilled: false, staleCount: 0, needs: [] },
      canEdit: false,
      canConfirm: false,
    }) as unknown as DealServicesView;

  it('"With:" names the department and who holds the task; no "Next step" line', () => {
    expect(serviceWithOwnerText(item({}))).toBe('Synthetic Purchase Jodhpur');
    expect(serviceWithOwnerText(item({ task: { taskId: 't', status: 'in_progress', assigneeName: null, assignedToYou: true, supplierConfirmedAt: null } }))).toBe('You');
    expect(serviceWithOwnerText(item({ task: { taskId: 't', status: 'not_started', assigneeName: null, assignedToYou: false, supplierConfirmedAt: null } }))).toBe('not taken yet');
    expect(serviceWithOwnerText(item({ state: 'planned', task: null }))).toBe('after the booking is submitted');
    const html = renderToStaticMarkup(createElement(DealServicesCard, { services: services([item({})]) }));
    expect(html).toContain('Purchase · Synthetic Purchase Jodhpur');
    expect(html).not.toContain('Next step');
  });

  it('"Package approval: Waiting for package approval" only on Purchase services still to book, only while the package waits', () => {
    const rows = [
      item({}),
      item({ itemId: 'i2', itemNo: 2, title: 'Synthetic resort, Munnar', task: { taskId: 't2', status: 'supplier_confirmed', assigneeName: null, assignedToYou: false, supplierConfirmedAt: '2026-11-27T00:00:00Z' } }),
      item({ itemId: 'i3', itemNo: 3, serviceType: 'flight', department: 'flight', title: 'COK → DEL', purchaseBudgetPaise: undefined }),
    ];
    const waiting = renderToStaticMarkup(createElement(DealServicesCard, { services: services(rows), packageApprovalPending: true }));
    expect(waiting.match(/Waiting for package approval/g)).toHaveLength(1);
    expect(waiting).toContain('Package approval');
    const approved = renderToStaticMarkup(createElement(DealServicesCard, { services: services(rows) }));
    expect(approved).not.toContain('Package approval');
  });

  it('the review words (contract section 5)', () => {
    expect(DEAL_REVIEW_WORD).toEqual({ pending: 'Waiting for package approval', returned: 'Returned by Accounts', approved: 'Package approved by Accounts' });
  });
});

describe('DC1 Documents and History', () => {
  const row = (kind: string, context: Record<string, unknown>) => ({ kind, id: '00000000-0000-4000-8000-000000000099', fileName: 'f.pdf', mime: 'application/pdf', uploadedAt: '2026-11-26T00:00:00Z', context });

  it('quotation and itinerary rows are dropped; hotel vouchers, e-tickets and boarding passes are listed', () => {
    const rows = toDealDocumentViews({
      files: [
        row('quotation_acceptance', {}),
        row('itinerary_pdf', { pdfKind: 'final' }),
        row('purchase_file', { department: 'purchase', fileKind: 'customer_voucher' }),
        row('department_file', { department: 'flight', fileKind: 'e_ticket' }),
        row('department_file', { department: 'flight', fileKind: 'boarding_pass' }),
      ],
    });
    expect(rows?.map((r) => r.kind)).toEqual(['purchase_file', 'department_file', 'department_file']);
    const docs = ws({ tab: 'documents', documentsAvailable: true, documents: rows! });
    expect(docs.current).toBe('documents');
    expect(JSON.stringify(docs.documents)).not.toMatch(/quotation|itinerar/);
  });

  it('Documents is listed only when the documents read exists; the old ?tab=quotations opens it', () => {
    expect(ws({ tab: 'quotations' }).current).not.toBe('documents');
    expect(ws({ tab: 'quotations', documentsAvailable: true, documents: [] }).current).toBe('documents');
  });

  it('History has no Quotations group', () => {
    const history = ws({ tab: 'history' }).history!;
    expect(history.state).toBe('ok');
    if (history.state !== 'ok') return;
    expect(dealHistoryGroups(history.events).map((g) => g.key)).toEqual(['payments']);
    expect(JSON.stringify(history)).not.toMatch(/quotation/i);
  });
});
