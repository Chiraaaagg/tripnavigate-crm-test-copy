import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DealDetail } from '@/modules/deals/dto';
import type { DealWorkspaceVM } from '@/modules/deals/workspace-contract';

const requireStaff = vi.fn();
const getVisibleDeal = vi.fn();
const loadBookingForDeal = vi.fn();
const loadBookNow = vi.fn();
const loadDealServices = vi.fn();
const loadWorkflowSettings = vi.fn();
const loadDealDocuments = vi.fn();
const loadDealDues = vi.fn();
const loadDealRefunds = vi.fn();
const loadCustomerDocuments = vi.fn();
const loadDealCustomerMessages = vi.fn();
// Change requests and their history (Services and tasks): observed, so a desk-only viewer can be shown never to start them.
const loadDealChangeRequests = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => null);
const loadChangeHistory = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => null);

vi.mock('@/modules/identity/server/session', () => ({ requireStaff: () => requireStaff() }));
vi.mock('@/modules/deals/server/queries', () => ({
  getVisibleDeal: (...a: unknown[]) => getVisibleDeal(...a),
  loadBitrixNameLookup: async () => ({ state: 'switched_off' }),
}));
vi.mock('@/modules/deals/server/documents', () => ({ loadDealDocuments: (...a: unknown[]) => loadDealDocuments(...a) }));
vi.mock('@/modules/fulfilment/server/queries', () => ({
  loadBookingForDeal: (...a: unknown[]) => loadBookingForDeal(...a),
}));
vi.mock('@/modules/fulfilment/server/intake', () => ({
  loadDealServices: (...a: unknown[]) => loadDealServices(...a),
  loadWorkflowSettings: (...a: unknown[]) => loadWorkflowSettings(...a),
}));
vi.mock('@/modules/fulfilment/server/book-now', () => ({
  BOOK_NOW_NOT_INSTALLED: 'not_installed',
  loadBookNow: (...a: unknown[]) => loadBookNow(...a),
}));
// Customer-money reads (R2 money fence): observed, so the page can be shown never to start them for a desk role.
vi.mock('@/modules/accounts-desk/server/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/accounts-desk/server/queries')>()),
  loadDealDues: (...a: unknown[]) => loadDealDues(...a),
}));
vi.mock('@/modules/refunds/server/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/refunds/server/queries')>()),
  loadDealRefunds: (...a: unknown[]) => loadDealRefunds(...a),
}));
vi.mock('@/modules/customer-documents/server/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/customer-documents/server/queries')>()),
  loadDealDocuments: (...a: unknown[]) => loadCustomerDocuments(...a),
}));
vi.mock('@/modules/customer-messages/server/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/customer-messages/server/queries')>()),
  loadDealCustomerMessages: (...a: unknown[]) => loadDealCustomerMessages(...a),
}));
vi.mock('@/modules/booking-changes/server/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/booking-changes/server/queries')>()),
  loadDealChangeRequests: (...a: unknown[]) => loadDealChangeRequests(...a),
  loadChangeHistory: (...a: unknown[]) => loadChangeHistory(...a),
}));
vi.mock('@/lib/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/config')>()),
  getAppConfig: () => ({ supabaseUrl: 'http://127.0.0.1:54321', supabasePublishableKey: 'sb_publishable_test' }),
}));

const { default: DealPage } = await import('@/app/app/deals/[id]/page');
const { DealWorkspaceView } = await import('@/views/deal-workspace/workspace');
const { HotelBookingPanel, HotelBookingUnavailable } = await import('@/views/booking-views');
const { LiveDealsRefresh } = await import('@/components/LiveDealsRefresh');
const { DealBookingUnavailable, DealBookNowCard } = await import('@/views/b11/book-views');
const { StartBookNowForm } = await import('@/views/b11/book-entry-forms');
const { DealCustomerDocumentsCard } = await import('@/views/customer-documents/deal-card');
const { DealHotelVouchersCard } = await import('@/views/customer-messages/deal-vouchers');
const { DealBillsCard } = await import('@/views/customer-documents/deal-bills-card');

const DEAL_ID = '00000000-0000-4000-8000-000000000001';

const salesDeal: DealDetail = {
  id: DEAL_ID,
  reference: 'BX-9411',
  title: 'Synthetic trip',
  branchName: 'Jodhpur',
  relation: 'owner',
  createdOn: '2026-10-06',
  assignments: [],
  commercial: { visible: true, currency: 'INR', sellingTotal: '₹1,23,456.00', estimatedMargin: '₹11,111.00' },
};
const purchaseDeal: DealDetail = { ...salesDeal, relation: 'assigned', commercial: { visible: false }, commercialAbsence: 'withheld' };

function find(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, type);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return null;
  if (node.type === type) return node;
  return find(node.props.children as ReactNode, type);
}

async function render(tab?: string) {
  const tree = (await DealPage({
    params: Promise.resolve({ id: DEAL_ID }),
    searchParams: Promise.resolve(tab === undefined ? {} : { tab }),
  })) as ReactNode;
  const view = find(tree, DealWorkspaceView);
  if (!view) throw new Error('expected the workspace view');
  return { view, workspace: view.props.workspace as DealWorkspaceVM };
}

describe('deal workspace page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireStaff.mockResolvedValue({ userId: 'u1' });
    getVisibleDeal.mockResolvedValue(salesDeal);
    // B1.1 Book now read: null = not an editor/acceptor (the legacy panel rules apply).
    loadBookNow.mockResolvedValue(null);
    loadBookingForDeal.mockResolvedValue(null);
    loadDealServices.mockResolvedValue(null);
    loadWorkflowSettings.mockResolvedValue({ serviceItemsEnabled: false });
    loadDealDocuments.mockResolvedValue({ state: 'ok', files: [] });
    loadDealDues.mockResolvedValue(null);
    loadDealRefunds.mockResolvedValue(null);
    loadCustomerDocuments.mockResolvedValue(null);
    loadDealCustomerMessages.mockResolvedValue(null);
  });

  it('passes only view models and server-rendered slots to the view (never BookNowView or DealDetail)', async () => {
    const { view } = await render();
    // Declutter DC1: Money and Documents come from the view models only (no route-placed cards). Issues batch 6
    // (contract 10.2, 10.3, 10.6): the "Completed" chip and the Money tab extras are server-rendered slots too.
    expect(Object.keys(view.props).sort()).toEqual(['completedChip', 'documentsExtra', 'live', 'messagesTab', 'reportPayment', 'servicePrices', 'servicesTab', 'startBookingForm', 'workspace']);
    expect(view.props).not.toHaveProperty('deal');
    expect(view.props).not.toHaveProperty('booking');
  });

  it('Overview by default (no services yet): no other tab body is rendered, and the settings read is not made', async () => {
    const { view, workspace } = await render();
    expect(workspace.current).toBe('overview');
    for (const slot of ['servicesTab', 'reportPayment', 'messagesTab']) expect(view.props[slot], slot).toBeUndefined();
    expect(loadWorkflowSettings).not.toHaveBeenCalled();
  });

  it('Services tab: loads the hotel booking for a visible deal and places the legacy panel', async () => {
    loadBookingForDeal.mockResolvedValue({ synthetic: true });
    const { view, workspace } = await render('services');
    expect(loadBookingForDeal).toHaveBeenCalledWith({ userId: 'u1' }, DEAL_ID);
    expect(loadWorkflowSettings).toHaveBeenCalled();
    expect(workspace.current).toBe('services');
    expect(find(view.props.servicesTab as ReactNode, HotelBookingPanel)).not.toBeNull();
    expect(workspace.header.status?.word).toBe('Hotel booking');
    expect(workspace.header.primary).toMatchObject({ kind: 'open_hotel_booking', href: `/app/deals/${DEAL_ID}?tab=services#hotel-booking` });
  });

  it('shows the unavailable panel (not "no booking") when the booking read fails', async () => {
    loadBookingForDeal.mockRejectedValue(new Error('read failed'));
    const { view, workspace } = await render('services');
    expect(find(view.props.servicesTab as ReactNode, HotelBookingUnavailable)).not.toBeNull();
    expect(workspace.header.status?.word).toBe('Could not load');
  });

  it('B1.1: a failed Book now read shows "could not be loaded", never the legacy hotel panel or "Not started"', async () => {
    loadBookingForDeal.mockResolvedValue({ synthetic: true });
    loadBookNow.mockRejectedValue(new Error('read failed'));
    const { view, workspace } = await render('services');
    expect(find(view.props.servicesTab as ReactNode, DealBookingUnavailable)).not.toBeNull();
    expect(find(view.props.servicesTab as ReactNode, HotelBookingPanel)).toBeNull();
    expect(workspace.header.status).toEqual({ state: 'could_not_load', word: 'Could not load' });
    expect(workspace.header.primary).toBeNull();
    expect(workspace.history).toBeUndefined();
    expect((await render('history')).workspace.history).toEqual({ state: 'error' });
  });

  it('places the live-update indicator for this one deal', async () => {
    const live = (await render()).view.props.live as ReactElement<Record<string, unknown>> | undefined;
    expect(live?.type).toBe(LiveDealsRefresh);
    expect(live?.props).toEqual({
      supabaseUrl: 'http://127.0.0.1:54321',
      supabasePublishableKey: 'sb_publishable_test',
      dealId: DEAL_ID,
    });
  });

  it('shows no panel and no primary when the viewer has no booking view', async () => {
    const { view, workspace } = await render('services');
    expect(find(view.props.servicesTab as ReactNode, HotelBookingPanel)).toBeNull();
    expect(workspace.header.primary).toBeNull();
    expect(view.props.startBookingForm).toBeUndefined();
  });

  it('DA-20: the header primary is the existing Start booking server-action form', async () => {
    loadBookNow.mockResolvedValue({
      dealId: DEAL_ID,
      stage: null,
      dealNotActive: false,
      serviceItemsEnabled: true,
      version: null,
      canEdit: true,
      checklist: [],
      items: [],
      progress: { total: 0, byState: { planned: 0, notStarted: 0, inProgress: 0, supplierConfirmed: 0 }, fulfilled: false, staleCount: 0, needs: [] },
      accountsReview: null,
    });
    const { view, workspace } = await render();
    expect(workspace.header.primary).toEqual({ kind: 'start_booking', label: 'Start booking' });
    const form = view.props.startBookingForm as ReactElement<Record<string, unknown>>;
    expect(form.type).toBe(StartBookNowForm);
    expect(form.props).toMatchObject({ dealId: DEAL_ID, label: 'Start booking', continueHref: `/app/deals/${DEAL_ID}/book/travellers` });
  });

  it('Purchase: ?tab=money renders Overview, no Money tab, and no amount anywhere in the props', async () => {
    getVisibleDeal.mockResolvedValue(purchaseDeal);
    const { view, workspace } = await render('money');
    expect(workspace.current).toBe('overview');
    expect(workspace.tabs.map((t) => t.tab)).not.toContain('money');
    expect(workspace).not.toHaveProperty('money');
    expect(JSON.stringify(workspace)).not.toMatch(/₹|selling|margin/i);
    expect(view.props.servicesTab).toBeUndefined();
  });

  it('Sales price reader: Money appears only on the Money tab, with the checked receipts (DC1: no deal value)', async () => {
    const rpc = vi.fn(async () => ({ data: [{ id: 'r1', receiptNo: 'RCPT-1', amountPaise: '2500000', mode: 'upi', receivedOn: '2026-10-12', status: 'verified' }], error: null }));
    requireStaff.mockResolvedValue({ userId: 'u1', supabase: { rpc } });
    expect((await render()).workspace).not.toHaveProperty('money');
    // Issues batch 5 (QU5, contract 4.7): Overview reads the Google review row. Issues batch 6: Overview may ask for the
    // "Completed" chip (deal_completion, no money). Never a money read off the Money tab.
    const moneyReads = ['deal_checked_receipts', 'booking_service_prices', 'deal_hotel_vouchers', 'deal_bill_summary'];
    const names = rpc.mock.calls.map((c) => (c as unknown[])[0] as string);
    expect(names.filter((n) => moneyReads.includes(n))).toEqual([]);
    expect(names).toContain('deal_google_review_get');
    const { workspace } = await render('money');
    expect(workspace.current).toBe('money');
    expect(rpc).toHaveBeenCalledWith('deal_checked_receipts', { p_deal_id: DEAL_ID });
    expect(workspace.money).not.toHaveProperty('dealValue');
    expect(workspace.money?.receipts).toEqual([{ id: 'r1', receiptNo: 'RCPT-1', amount: '₹25,000.00', mode: 'upi', receivedOn: '2026-10-12', status: 'verified' }]);
    expect(JSON.stringify(workspace.header)).not.toContain('₹');
    // Issues batch 6 (contract 10.3): the Hotel vouchers and Bills cards sit on the Documents tab, never on Money.
    const documentsReads = ['deal_hotel_vouchers', 'deal_bill_summary'];
    expect((rpc.mock.calls as unknown as unknown[][]).filter((c) => documentsReads.includes(c[0] as string))).toEqual([]);
    await render('documents');
    expect(rpc).toHaveBeenCalledWith('deal_hotel_vouchers', { p_deal_id: DEAL_ID });
  });

  it('Issues batch 6 (review M1): "Completed" shows only while customer documents is On for the Deal’s company', async () => {
    const done = { completed: true, completedAt: '2026-12-21T09:00:00Z', openServices: 0 };
    const rpc = vi.fn(async (fn: string): Promise<{ data: unknown; error: null }> => (fn === 'deal_completion' ? { data: done, error: null } : { data: null, error: null }));
    requireStaff.mockResolvedValue({ userId: 'u1', supabase: { rpc } });
    const chip = async () => ((await render()).view.props.completedChip as ReactElement<{ completion: unknown }>).props.completion;
    // Every batch 6 switch Off (customer documents Off): no chip, today's header.
    loadCustomerDocuments.mockResolvedValue({ enabled: false });
    expect(await chip()).toBeNull();
    // Not a customer documents reader (the read returns null) or a failed read: no chip.
    loadCustomerDocuments.mockResolvedValue(null);
    expect(await chip()).toBeNull();
    loadCustomerDocuments.mockRejectedValue(new Error('read failed'));
    expect(await chip()).toBeNull();
    // Bills On for the Deal's company: the chip.
    loadCustomerDocuments.mockResolvedValue({ enabled: true });
    expect(await chip()).toEqual(done);
    // A Deal that is not completed never asks the customer documents read.
    loadCustomerDocuments.mockClear();
    rpc.mockImplementation(async (fn: string) => (fn === 'deal_completion' ? { data: { ...done, completed: false, completedAt: null, openServices: 2 }, error: null } : { data: null, error: null }));
    expect(await chip()).toBeNull();
    expect(loadCustomerDocuments).not.toHaveBeenCalled();
  });

  it('Issues batch 6 (review minor 17): Documents shows the Customer documents card (manual "Release") only while the Bills area is open', async () => {
    const accountsDocs = { dealId: DEAL_ID, viewer: 'accounts', enabled: true, billing: { verified: true, missing: false }, candidates: { advances: [], invoice: null, creditNotes: [] }, documents: [] };
    let billsOpen = false;
    const rpc = vi.fn(async (fn: string): Promise<{ data: unknown; error: null }> => ({ data: fn === 'bills_area_open' ? billsOpen : null, error: null }));
    requireStaff.mockResolvedValue({ userId: 'u1', memberships: [{ roleCode: 'accounts' }], supabase: { rpc } });
    getVisibleDeal.mockResolvedValue({ ...salesDeal, relation: 'scope' });
    loadCustomerDocuments.mockResolvedValue(accountsDocs);
    const card = async () => find((await render('documents')).view.props.documentsExtra as ReactNode, DealCustomerDocumentsCard);
    // Every batch 6 switch Off (the Bills area closed): no card and no customer documents read.
    expect(await card()).toBeNull();
    expect(loadCustomerDocuments).not.toHaveBeenCalled();
    // Bills On, Accounts: the card with the Accounts actions, beside the Bills card.
    billsOpen = true;
    const on = await card();
    expect(on).not.toBeNull();
    expect(on?.props).toMatchObject({ dealId: DEAL_ID, numberPrefix: 'BX-9411' });
    expect(on?.props.actions).toBeTruthy();
    // Customer documents Off for this Deal's company: still nothing (no "not switched on yet" notice).
    loadCustomerDocuments.mockResolvedValue({ ...accountsDocs, enabled: false });
    expect(await card()).toBeNull();
    // Not on the Documents tab: never read.
    loadCustomerDocuments.mockClear();
    await render('money');
    expect(loadCustomerDocuments).not.toHaveBeenCalled();
  });

  it('Issues batch 6 (review minor 12, 22): with every switch Off a failed vouchers or bills read draws nothing on Documents', async () => {
    let on = false;
    const rpc = vi.fn(async (fn: string): Promise<{ data: unknown; error: { code: string } | null }> => {
      if (fn === 'bills_area_open') return { data: on, error: null };
      if (fn === 'dc_switches_get') return { data: { salesSendsVoucher: on }, error: null };
      return { data: null, error: { code: 'XX000' } };
    });
    requireStaff.mockResolvedValue({ userId: 'u1', memberships: [{ roleCode: 'accounts' }], supabase: { rpc } });
    getVisibleDeal.mockResolvedValue({ ...salesDeal, relation: 'scope' });
    // Off: the failed reads show no card at all (the Deal page looks as before batch 6).
    const off = await render('documents');
    expect(off.view.props.documentsExtra).toBeUndefined();
    // On: the same failures show their "could not be loaded" cards.
    on = true;
    const extra = (await render('documents')).view.props.documentsExtra as ReactNode;
    expect(find(extra, DealHotelVouchersCard)?.props.data).toBe('error');
    expect(find(extra, DealBillsCard)?.props.summary).toBe('error');
  });

  it('Money: a refused receipts read (42501) shows no receipts section; any other failure is "could not be loaded"', async () => {
    const rpc = vi.fn(async (): Promise<{ data: unknown; error: { code: string } | null }> => ({ data: null, error: { code: '42501' } }));
    requireStaff.mockResolvedValue({ userId: 'u1', supabase: { rpc } });
    expect((await render('money')).workspace.money).not.toHaveProperty('receipts');
    rpc.mockResolvedValue({ data: null, error: { code: 'XX000' } });
    expect((await render('money')).workspace.money?.receipts).toBe('error');
    rpc.mockResolvedValue({ data: [{ id: 'r1', receiptNo: 'RCPT-1', amountPaise: 'oops', mode: 'upi', receivedOn: '2026-10-12', status: 'verified' }], error: null });
    expect((await render('money')).workspace.money?.receipts).toBe('error');
  });

  it('Documents: listed, but read only when its tab is open; rows and links pass through unchanged', async () => {
    const { workspace } = await render();
    expect(workspace.tabs.map((t) => t.tab)).toContain('documents');
    expect(loadDealDocuments).not.toHaveBeenCalled();
    const row = { kind: 'id_proof', id: 'f1', fileName: 'id.jpg', mime: 'image/jpeg', uploadedAt: '2026-10-10T00:00:00Z', context: { travellerSeq: 1 }, href: '/app/id-proofs/f1' };
    loadDealDocuments.mockResolvedValue({ state: 'ok', files: [row] });
    const docs = await render('documents');
    expect(loadDealDocuments).toHaveBeenCalledTimes(1);
    expect(loadDealDocuments).toHaveBeenCalledWith({ userId: 'u1' }, DEAL_ID);
    expect(docs.workspace.current).toBe('documents');
    expect(docs.workspace.documents).toEqual({ state: 'ok', rows: [row] });
  });

  it('Documents: a failed read is "could not be loaded"; a database without the read hides the tab', async () => {
    loadDealDocuments.mockResolvedValue({ state: 'error' });
    expect((await render('documents')).workspace.documents).toEqual({ state: 'error' });
    loadDealDocuments.mockResolvedValue({ state: 'not_installed' });
    const old = await render('documents');
    expect(old.workspace.current).toBe('overview');
    expect(old.workspace.tabs.map((t) => t.tab)).not.toContain('documents');
    expect(old.workspace).not.toHaveProperty('documents');
  });

  it('Purchase: Documents shows only what the read returned for them, and no money', async () => {
    getVisibleDeal.mockResolvedValue(purchaseDeal);
    loadDealDocuments.mockResolvedValue({ state: 'ok', files: [] });
    const { workspace } = await render('documents');
    expect(workspace.documents).toEqual({ state: 'ok', rows: [] });
    expect(JSON.stringify(workspace)).not.toMatch(/₹|selling|margin/i);
  });

  describe('one start or continue control on any tab (lead ruling 3)', () => {
    const progress0 = { total: 0, byState: { planned: 0, notStarted: 0, inProgress: 0, supplierConfirmed: 0 }, fulfilled: false, staleCount: 0, needs: [] };
    const base = { dealId: DEAL_ID, stage: null, dealNotActive: false, serviceItemsEnabled: true, canEdit: true, canOpenRevision: true, items: [], progress: progress0, accountsReview: null };
    const draft = { versionId: 'v1', versionNo: 1, status: 'draft', serviceType: 'package', savedAt: null, savedByName: null, revisesVersionId: null };
    const scenarios: Array<[string, Record<string, unknown>]> = [
      ['not started (DA-20)', { ...base, version: null, checklist: [] }],
      ['draft with things to finish (DA-23)', { ...base, version: draft, checklist: [{ code: 'missing_acceptance_proof', section: 'payment', blocking: true, owner: 'sales', text: 'Synthetic', itemNos: [], travellerSeqs: [] }] }],
      ['draft ready (DA-24)', { ...base, version: draft, checklist: [] }],
      ['returned (DA-26)', { ...base, version: { ...draft, status: 'confirmed' }, checklist: [], accountsReview: { status: 'returned', reviewedAt: null, reason: null, reasonHidden: true } }],
    ];

    function controls(view: ReactElement<Record<string, unknown>>, workspace: DealWorkspaceVM): number {
      const kinds = ['start_booking', 'continue_booking', 'review_and_submit', 'fix_and_send_again'];
      const header = kinds.includes(workspace.header.primary?.kind ?? '') ? 1 : 0;
      let body = 0;
      for (const slot of [view.props.servicesTab, view.props.messagesTab] as ReactNode[]) {
        if (find(slot, StartBookNowForm)) body += 1;
        if (find(slot, DealBookNowCard)) body += 1;
      }
      return header + body;
    }

    for (const [name, bookNow] of scenarios) {
      it(`${name}: exactly one, in the header, on every tab`, async () => {
        loadBookNow.mockResolvedValue(bookNow);
        for (const tab of [undefined, 'services', 'quotations', 'money', 'history', 'documents', 'messages']) {
          const { view, workspace } = await render(tab);
          expect(controls(view, workspace), `tab ${tab ?? 'overview'}`).toBe(1);
        }
      });
    }

    it('a viewer who may not start still sees the booking card (no start control) on the Services tab', async () => {
      loadBookNow.mockResolvedValue({ ...base, canEdit: false, version: null, checklist: [] });
      const { view, workspace } = await render('services');
      expect(workspace.header.primary).toBeNull();
      const card = find(view.props.servicesTab as ReactNode, DealBookNowCard);
      expect(card).not.toBeNull();
      expect(card?.props).not.toHaveProperty('startForm');
      expect(find(view.props.servicesTab as ReactNode, StartBookNowForm)).toBeNull();
    });
  });

  it('Purchase without a readable booking: no status word and "see Services and tasks"', async () => {
    getVisibleDeal.mockResolvedValue(purchaseDeal);
    const { workspace } = await render();
    expect(workspace.header).not.toHaveProperty('status');
    expect(workspace.header.next).toEqual({ text: 'see Services and tasks' });
    expect(workspace.header.primary).toBeNull();
  });

  it('Purchase assignee: header shows their own task word, never "Being arranged"', async () => {
    getVisibleDeal.mockResolvedValue(purchaseDeal);
    loadDealServices.mockResolvedValue({
      dealId: DEAL_ID,
      version: { versionId: 'v1', versionNo: 1, status: 'confirmed', rowVersion: 1, contentHash: 'h', serviceType: 'package' },
      items: [{ itemNo: 1, department: 'purchase', state: 'active', task: { taskId: 't1', status: 'not_started', assignedToYou: true } }],
      progress: { total: 1, byState: { planned: 0, notStarted: 1, inProgress: 0, supplierConfirmed: 0 }, fulfilled: false, staleCount: 0, needs: [] },
      canEdit: false,
      canConfirm: false,
    });
    const { workspace } = await render();
    expect(workspace.header.status).toEqual({ state: 'own_task', word: 'Waiting to be taken' });
    expect(workspace.header.primary).toMatchObject({ kind: 'see_team_tasks' });
  });
});

describe('R2 Deal page: default tab, declutter DC1 reads and the money fence', () => {
  const services = {
    dealId: DEAL_ID,
    version: { versionId: 'v1', versionNo: 1, status: 'confirmed', rowVersion: 1, contentHash: 'h', serviceType: 'package' },
    items: [{ itemId: 'i1', itemNo: 1, serviceType: 'hotel', department: 'purchase', state: 'active', title: 'Synthetic hotel', facts: {}, factsHash: 'h', task: { taskId: 't1', status: 'in_progress', assignedToYou: true }, nextStep: {} }],
    progress: { total: 1, byState: { planned: 0, notStarted: 0, inProgress: 1, supplierConfirmed: 0 }, fulfilled: false, staleCount: 0, needs: [] },
    canEdit: false,
    canConfirm: false,
  };

  // The viewer's own session client: only the receipts read uses rpc on this page.
  const rpc = vi.fn<(fn: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => ({ data: [], error: null }));
  const staffAs = (roleCode: string) => ({ userId: 'u1', memberships: [{ roleCode }], supabase: { rpc } });
  const receiptReads = () => rpc.mock.calls.filter(([fn]) => fn === 'deal_checked_receipts').length;

  beforeEach(() => {
    vi.clearAllMocks();
    requireStaff.mockResolvedValue(staffAs('sales'));
    getVisibleDeal.mockResolvedValue(salesDeal);
    loadBookNow.mockResolvedValue(null);
    loadBookingForDeal.mockResolvedValue(null);
    loadDealServices.mockResolvedValue(services);
    loadWorkflowSettings.mockResolvedValue({ serviceItemsEnabled: false });
    loadDealDocuments.mockResolvedValue({ state: 'ok', files: [] });
    loadDealDues.mockResolvedValue(null);
    loadDealRefunds.mockResolvedValue(null);
    loadCustomerDocuments.mockResolvedValue(null);
    loadDealCustomerMessages.mockResolvedValue(null);
  });

  it('the Sales owner of a Deal with services opens on Services and tasks; its reads start once the tab is known', async () => {
    const { view, workspace } = await render();
    expect(workspace.current).toBe('services');
    expect(view.props.servicesTab).toBeDefined();
    expect(loadWorkflowSettings).toHaveBeenCalledTimes(1);
    // Overview stays one click away: its link carries ?tab=overview.
    expect(workspace.tabs[0]).toMatchObject({ tab: 'overview', href: `/app/deals/${DEAL_ID}?tab=overview`, current: false });
    // Money reads are not part of Services and tasks.
    expect(receiptReads()).toBe(0);
    expect(loadDealCustomerMessages).not.toHaveBeenCalled();
  });

  it('?tab=quotations opens Documents: the file list only, no customer documents, quotation or itinerary read (DC1)', async () => {
    const { view, workspace } = await render('quotations');
    expect(workspace.current).toBe('documents');
    expect(loadDealDocuments).toHaveBeenCalledTimes(1);
    expect(loadCustomerDocuments).not.toHaveBeenCalled();
    expect(view.props.servicesTab).toBeUndefined();
  });

  it('Money tab: the checked receipts are read only there, for a price reader; dues and refunds never (DC1)', async () => {
    const { workspace } = await render('money');
    expect(workspace.current).toBe('money');
    expect(receiptReads()).toBe(1);
    expect(workspace.money?.receipts).toEqual([]);
    expect(loadDealDues).not.toHaveBeenCalled();
    expect(loadDealRefunds).not.toHaveBeenCalled();
  });

  it('Messages tab: the customer-message read runs only there', async () => {
    const { view, workspace } = await render('messages');
    expect(workspace.current).toBe('messages');
    expect(loadDealCustomerMessages).toHaveBeenCalledTimes(1);
    expect(view.props.messagesTab).toBeDefined();
  });

  // A branch Manager reading the Deal through a deal.read grant has no price summary (commercialAbsence
  // 'withheld'). Declutter DC1: the dues and refunds cards left the Deal page, so Money is not listed for them.
  const managerDeal: DealDetail = { ...salesDeal, relation: 'scope', commercial: { visible: false }, commercialAbsence: 'withheld' };

  it('branch Manager through deal.read (no price summary): no Money tab, no receipts, dues or refunds read (DC1)', async () => {
    requireStaff.mockResolvedValue(staffAs('manager'));
    getVisibleDeal.mockResolvedValue(managerDeal);
    for (const tab of ['money', 'services']) {
      const { view, workspace } = await render(tab);
      expect(workspace.tabs.map((t) => t.tab), `tab ${tab}`).not.toContain('money');
      expect(workspace.current, `tab ${tab}`).not.toBe('money');
      expect(workspace).not.toHaveProperty('money');
      expect(view.props.reportPayment).toBeUndefined();
      expect(JSON.stringify(workspace)).not.toMatch(/₹|selling|margin/i);
    }
    expect(receiptReads()).toBe(0);
    expect(loadDealDues).not.toHaveBeenCalled();
    expect(loadDealRefunds).not.toHaveBeenCalled();
  });

  for (const role of ['purchase', 'flight', 'visa']) {
    it(`${role} only, even on a Deal whose price is readable: no Money tab, no customer-money or change-request read`, async () => {
      requireStaff.mockResolvedValue(staffAs(role));
      getVisibleDeal.mockResolvedValue({ ...salesDeal, relation: 'assigned' });
      for (const tab of ['money', 'services']) {
        const { view, workspace } = await render(tab);
        expect(workspace.tabs.map((t) => t.tab), `tab ${tab}`).not.toContain('money');
        expect(workspace.current, `tab ${tab}`).not.toBe('money');
        expect(view.props.reportPayment, `reportPayment on tab ${tab}`).toBeUndefined();
      }
      // The receipts read is never started for a desk-only viewer (the database refuses it too: 42501).
      expect(receiptReads()).toBe(0);
      expect(loadDealDues).not.toHaveBeenCalled();
      expect(loadDealRefunds).not.toHaveBeenCalled();
      expect(loadDealChangeRequests).not.toHaveBeenCalled();
      expect(loadChangeHistory).not.toHaveBeenCalled();
    });

    it(`${role} only: no customer-money read on any tab or old address, and no money anywhere in the props`, async () => {
      requireStaff.mockResolvedValue(staffAs(role));
      getVisibleDeal.mockResolvedValue(purchaseDeal);
      for (const tab of [undefined, 'overview', 'services', 'quotations', 'documents', 'money', 'messages', 'history', 'nope']) {
        const { view, workspace } = await render(tab);
        const listed = workspace.tabs.map((t) => t.tab);
        expect(listed, `tab ${tab}`).not.toContain('money');
        expect(listed, `tab ${tab}`).not.toContain('messages');
        expect(workspace, `tab ${tab}`).not.toHaveProperty('money');
        expect(workspace.overview ?? {}, `tab ${tab}`).not.toHaveProperty('money');
        expect(JSON.stringify(workspace), `tab ${tab}`).not.toMatch(/₹|selling|margin/i);
        for (const slot of ['reportPayment', 'messagesTab']) expect(view.props[slot], `${slot} on tab ${tab}`).toBeUndefined();
        expect(JSON.stringify(workspace), `tab ${tab}`).not.toMatch(/receipt/i);
      }
      expect(receiptReads()).toBe(0);
      // Issues batch 6: no completion, price per service, hotel voucher or bill read for a desk-only viewer.
      const batch6Reads = ['deal_completion', 'booking_service_prices', 'deal_hotel_vouchers', 'deal_bill_summary'];
      expect(rpc.mock.calls.filter(([fn]) => batch6Reads.includes(fn))).toEqual([]);
      expect(loadDealDues).not.toHaveBeenCalled();
      expect(loadDealRefunds).not.toHaveBeenCalled();
      expect(loadCustomerDocuments).not.toHaveBeenCalled();
      expect(loadDealCustomerMessages).not.toHaveBeenCalled();
      expect(loadDealChangeRequests).not.toHaveBeenCalled();
      expect(loadChangeHistory).not.toHaveBeenCalled();
    });
  }
});
