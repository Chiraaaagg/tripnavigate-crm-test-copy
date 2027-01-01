import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildLeadWorkspace, leadOwnerVM, parseLeadTab, visibleLeadTabs, type LeadRecordInput } from '@/modules/leads/record';

/*
 * Lead record (LE-02, FP-014, FP-015) after the declutter (3 December 2026):
 * one view (Overview), no Quotations or Bitrix details tab, no "New
 * quotation", "Next:" without a person, and the route reads no quotation.
 * Hidden and missing Leads still give the same answer. Synthetic data.
 */

const LEAD_ID = '00000000-0000-4000-8000-0000000000d1';

const lead: LeadRecordInput = {
  id: LEAD_ID,
  reference: 'BXL-501',
  title: 'Synthetic couple, Udaipur',
  branchName: 'Jodhpur',
  relation: 'owner',
  ownerName: 'Synthetic Sales',
  source: {
    sourceLeadId: '501',
    statusId: 'NEW',
    sourceCode: 'WEB',
    sourceCreatedAt: '2026-10-01T05:00:00Z',
    lastSyncedAt: '2026-10-18T05:00:00Z',
    lastVerifiedAt: '2026-10-19T05:00:00Z',
    stale: false,
  },
};

describe('Lead record view model', () => {
  it('Overview is the only tab; every ?tab value, old addresses included, renders Overview', () => {
    expect(visibleLeadTabs()).toEqual(['overview']);
    for (const raw of [undefined, '', 'nope', ['bitrix'], 1, 'quotations', 'bitrix']) expect(parseLeadTab(raw)).toBe('overview');
    for (const tab of ['quotations', 'bitrix', undefined]) {
      const vm = buildLeadWorkspace({ lead, tab });
      expect(vm.current).toBe('overview');
      expect(vm.tabs).toEqual([{ tab: 'overview', label: 'Overview', href: `/app/leads/${LEAD_ID}`, current: true }]);
    }
  });

  it('never offers "New quotation", for any viewer, and ignores a quotation list an older caller passes', () => {
    for (const relation of ['owner', 'branch_manager', 'integration_admin'] as const) {
      expect(buildLeadWorkspace({ lead: { ...lead, relation }, tab: undefined }).header.canCreateQuotation).toBe(false);
    }
    const legacy = buildLeadWorkspace({ lead, tab: 'quotations', quotations: { quotations: [], canCreate: true } });
    expect(legacy.header.canCreateQuotation).toBe(false);
    expect(legacy.current).toBe('overview');
  });

  it('header: status and source fall back while the name switch is off; Next names nobody', () => {
    const vm = buildLeadWorkspace({ lead, tab: undefined });
    expect(vm.header.status).toEqual({ code: 'NEW', name: null, labelState: 'switched_off' });
    expect(vm.header.owner).toEqual({ kind: 'you' });
    expect(vm.header.next).toEqual({ text: 'follow up in Bitrix' });
    expect(vm.overview?.source).toEqual({ code: 'WEB', name: null, labelState: 'switched_off' });
  });

  it('a found name is shown; an unreadable list falls back', () => {
    const names = { state: 'on' as const, names: new Map([['STATUS\u0000NEW', { name: 'New lead', missing: false }]]) };
    expect(buildLeadWorkspace({ lead, tab: undefined, names }).header.status).toEqual({ code: 'NEW', name: 'New lead', labelState: 'named' });
    expect(buildLeadWorkspace({ lead, tab: undefined, names: { state: 'list_unreadable' } }).header.status.labelState).toBe('list_unreadable');
  });

  it('carries the Bitrix lead number for the Overview row "Bitrix lead"; no contact field', () => {
    const vm = buildLeadWorkspace({ lead: { ...lead, relation: 'branch_manager' }, tab: undefined });
    expect(vm.bitrix).toMatchObject({ sourceLeadId: '501', lastCheckedAt: '2026-10-19T05:00:00Z', lastChangeAt: '2026-10-18T05:00:00Z', relation: 'branch_manager' });
    expect(vm.overview).toMatchObject({ createdInBitrixAt: '2026-10-01T05:00:00Z', branchName: 'Jodhpur' });
    expect(JSON.stringify(vm)).not.toMatch(/phone|email|mobile|₹/i);
  });

  it('owner words: you, named colleague, unnamed colleague, waiting; "Next:" is the same for all', () => {
    expect(leadOwnerVM({ relation: 'owner', ownerName: null })).toEqual({ kind: 'you' });
    expect(leadOwnerVM({ relation: 'branch_manager', ownerName: ' Synthetic Sales ' })).toEqual({ kind: 'colleague', displayName: 'Synthetic Sales' });
    expect(leadOwnerVM({ relation: 'branch_manager', ownerName: null })).toEqual({ kind: 'colleague' });
    expect(leadOwnerVM({ relation: 'branch_manager', ownerName: null, ownerState: 'waiting' })).toEqual({ kind: 'waiting' });
    const waiting = buildLeadWorkspace({ lead: { ...lead, relation: 'branch_manager', ownerName: null, ownerState: 'waiting' }, tab: undefined });
    expect(waiting.header.next).toEqual({ text: 'follow up in Bitrix' });
    expect(buildLeadWorkspace({ lead: { ...lead, relation: 'branch_manager', ownerName: null }, tab: undefined }).header.next).toEqual({ text: 'follow up in Bitrix' });
  });
});

describe('Lead page route', () => {
  const requireStaff = vi.fn();
  const loadLead = vi.fn();
  const loadQuotationsForLead = vi.fn();
  const loadBitrixNameLookup = vi.fn();

  vi.doMock('@/modules/identity/server/session', () => ({ requireStaff: () => requireStaff() }));
  vi.doMock('@/modules/leads/server/queries', () => ({ loadLead: (...a: unknown[]) => loadLead(...a) }));
  vi.doMock('@/modules/deals/server/queries', () => ({ loadBitrixNameLookup: (...a: unknown[]) => loadBitrixNameLookup(...a) }));
  // A spy on the quotation read: the declutter route must never call it.
  vi.doMock('@/modules/quotations/server/queries', () => ({
    QUOTATIONS_NOT_INSTALLED: 'not_installed',
    loadQuotationsForLead: (...a: unknown[]) => loadQuotationsForLead(...a),
  }));

  async function render(tab?: string) {
    const { default: LeadPage } = await import('@/app/app/leads/[id]/page');
    return (await LeadPage({ params: Promise.resolve({ id: LEAD_ID }), searchParams: Promise.resolve(tab === undefined ? {} : { tab }) })) as ReactNode;
  }

  function el(node: ReactNode): ReactElement<Record<string, unknown>> {
    if (!isValidElement<Record<string, unknown>>(node)) throw new Error('expected an element');
    return node;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    requireStaff.mockResolvedValue({ userId: 'u-sales' });
    loadLead.mockResolvedValue(lead);
    loadQuotationsForLead.mockResolvedValue({ quotations: [], canCreate: true });
    loadBitrixNameLookup.mockResolvedValue({ state: 'switched_off' });
  });

  it('reads no quotation, on any tab', async () => {
    for (const tab of [undefined, 'quotations', 'bitrix']) await render(tab);
    expect(loadQuotationsForLead).not.toHaveBeenCalled();
  });

  it('a hidden or missing Lead shows the same not-found view', async () => {
    const { LeadNotFoundView, LeadsNoPermissionView } = await import('@/views/lead-views');
    loadLead.mockResolvedValue(null);
    expect(el(await render('quotations')).type).toBe(LeadNotFoundView);
    loadLead.mockResolvedValue('no_permission');
    expect(el(await render()).type).toBe(LeadsNoPermissionView);
  });

  it('renders the one-view Lead page, also for an old ?tab=quotations address, with no quotation slot', async () => {
    const { LeadWorkspaceView } = await import('@/views/lead-views');
    for (const tab of [undefined, 'quotations']) {
      const page = el(await render(tab));
      expect(page.type).toBe(LeadWorkspaceView);
      expect(page.props.quotationsTab).toBeUndefined();
      const ws = page.props.workspace as { current: string; tabs: Array<{ tab: string }>; header: { canCreateQuotation: boolean } };
      expect(ws.current).toBe('overview');
      expect(ws.tabs.map((t) => t.tab)).toEqual(['overview']);
      expect(ws.header.canCreateQuotation).toBe(false);
    }
  });

  it('a Lead waiting for an owner shows "waiting" in the header and names nobody', async () => {
    loadLead.mockResolvedValue({ ...lead, relation: 'branch_manager', ownerName: null, ownerState: 'waiting' });
    const ws = el(await render()).props.workspace as { header: { owner: unknown; next: unknown } };
    expect(ws.header.owner).toEqual({ kind: 'waiting' });
    expect(ws.header.next).toEqual({ text: 'follow up in Bitrix' });
  });

  it('a failed name read falls back to the code wording', async () => {
    loadBitrixNameLookup.mockRejectedValue(new Error('down'));
    const ws = el(await render()).props.workspace as { header: { status: { labelState: string } } };
    expect(ws.header.status.labelState).toBe('list_unreadable');
  });
});
