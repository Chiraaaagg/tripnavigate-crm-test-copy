import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ViewerAccess } from '@/modules/access/policy';
import { SEARCH_FIELD } from '@/modules/search/contracts';
import { SEARCH_TEXT } from '@/modules/search/text';

/*
 * Phone search through the server actions (phone-search-contract.md 6.4 and
 * 7.2; tests T-U-3, T-U-4, T-U-5 Deals-still-shown, T-U-6 merge). Fake
 * session client (the real crm_search_phone wrapper over a fake rpc), a
 * mocked crm_search wrapper and a mocked Bitrix look-up. Synthetic numbers
 * and ids only.
 */

const requireStaff = vi.fn();
const runCrmSearch = vi.fn();
const lookupLeadsByMobile = vi.fn();
/** Order of the database phone call and the Bitrix look-up. */
let order: string[] = [];

vi.mock('server-only', () => ({}));
vi.mock('@/modules/identity/server/session', () => ({
  requireStaff: () => requireStaff(),
  visibleBranches: (supabase: { from: (t: string) => { select: (c: string) => unknown } }) => supabase.from('branches').select('id, name, is_head_office'),
}));
vi.mock('@/modules/search/server/crm-search', () => ({ runCrmSearch: (...a: unknown[]) => runCrmSearch(...a) }));
vi.mock('@/modules/search/server/lead-phone-lookup', () => ({
  lookupLeadsByMobile: (...a: unknown[]) => {
    order.push('bitrix');
    return lookupLeadsByMobile(...a);
  },
}));

const actions = await import('@/modules/search/server/actions');

const E = 'entity-hc';
const ME = 'a0000000-0000-4000-8000-000000000001';
const M = '9000000001';
const TYPED = '+91 90000 00001';
const lid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const did = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const lead = (n: number) => ({
  id: lid(n),
  reference: `BXL-${n}`,
  title: `Synthetic lead ${n}`,
  branch_id: 'jdh',
  owner_user_id: ME,
  source_lead_id: n,
  source_status_id: 'NEW',
  source_id_code: 'WEBFORM',
  source_created_at: '2026-10-04T05:00:00Z',
  last_synced_at: '2026-10-22T10:00:00Z',
  last_verified_at: '2026-10-22T10:00:00Z',
  source_portal: 'synthetic-member-1',
});

const deal = (n: number) => ({
  id: did(n),
  legal_entity_id: E,
  branch_id: 'jdh',
  reference: `BX-${n}`,
  title: `Synthetic deal ${n}`,
  owner_user_id: ME,
  created_at: '2026-10-01T00:00:00Z',
  source_system: 'bitrix',
  source_deal_id: n,
  source_stage_id: 'C1:WON',
  last_synced_at: '2026-10-22T10:00:00Z',
  last_verified_at: '2026-10-22T10:00:00Z',
  deal_assignments: [{ deal_id: did(n), user_id: ME, assignment_kind: 'sales' }],
  owner: { display_name: 'Synthetic Me' },
});

let calls: Array<{ table: string; ops: Array<[string, unknown[]]> }> = [];
let leadRows: unknown[] = [];
let dealRows: unknown[] = [];
let phoneReply: { data?: unknown; error?: { code?: string; message?: string; hint?: string | null } | null } = {};
const rpc = vi.fn();

function from(table: string) {
  const entry = { table, ops: [] as Array<[string, unknown[]]> };
  calls.push(entry);
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'in', 'is', 'or', 'order', 'range', 'maybeSingle']) {
    chain[m] = (...args: unknown[]) => {
      entry.ops.push([m, args]);
      return chain;
    };
  }
  chain.then = (resolve: (v: unknown) => void) => {
    if (table === 'crm_leads') {
      const wanted = (entry.ops.find(([m, a]) => m === 'in' && a[0] === 'id')?.[1][1] as string[] | undefined) ?? [];
      return resolve({ data: (leadRows as Array<{ id: string }>).filter((r) => wanted.includes(r.id)), error: null });
    }
    if (table === 'deals') return resolve({ data: dealRows, error: null });
    if (table === 'branches') return resolve({ data: [{ id: 'jdh', name: 'Jodhpur', is_head_office: false }], error: null });
    return resolve({ data: [], error: null });
  };
  return chain;
}

function staffWith(roles: string[]) {
  const access: ViewerAccess = {
    userId: ME,
    memberships: roles.map((roleCode) => ({ legalEntityId: E, branchId: 'jdh', roleCode })),
    rolePermissions: [{ roleCode: 'sales', permissionCode: 'deal.read', scope: 'own' }],
    grants: [],
  };
  return { userId: ME, displayName: 'Synthetic Me', email: 'me@example.test', memberships: [], access, supabase: { from, rpc } };
}

function form(q: string): FormData {
  const fd = new FormData();
  fd.set(SEARCH_FIELD.query, q);
  return fd;
}

const hit = (kind: 'deal' | 'lead', n: number) => ({ id: kind === 'deal' ? did(n) : lid(n), reference: `${kind === 'deal' ? 'BX' : 'BXL'}-${n}` });
function okReply(over: Record<string, unknown> = {}) {
  return { status: 'ok', deals: [], leads: [], dealsMore: false, leadsMore: false, leadLookup: false, remaining: 29, ...over };
}
const textOutcome = (query: string) => ({ ok: true, query, page: { hits: [], nextAfter: null }, titlesSearched: false });
const phoneCalls = () => rpc.mock.calls.filter(([fn]) => fn === 'crm_search_phone');

beforeEach(() => {
  vi.clearAllMocks();
  calls = [];
  order = [];
  leadRows = [];
  dealRows = [];
  phoneReply = { data: okReply() };
  requireStaff.mockResolvedValue(staffWith(['sales']));
  lookupLeadsByMobile.mockResolvedValue({ state: 'checked', leadIds: [], capped: false });
  rpc.mockImplementation((fn: string) => {
    if (fn === 'crm_search_phone') {
      order.push('database');
      return Promise.resolve({ data: phoneReply.data ?? null, error: phoneReply.error ?? null });
    }
    return Promise.resolve(
      fn === 'bitrix_name_map' ? { data: { enabled: false, readAt: null, names: [] }, error: null } : { data: [], error: null },
    );
  });
});

describe('list actions route a full mobile to the phone search (T-U-3)', () => {
  it('Deals: crm_search_phone with the ten digits and kind deal; never crm_search; the number is not echoed', async () => {
    phoneReply = { data: okReply({ deals: [hit('deal', 2), hit('deal', 1)], dealsMore: true }) };
    dealRows = [deal(1), deal(2)];
    const result = await actions.searchDealsAction(form(TYPED));
    expect(phoneCalls()).toEqual([['crm_search_phone', { p_phone: M, p_kind: 'deal', p_limit: 20 }]]);
    expect(runCrmSearch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, kind: 'deal', query: '', nextAfter: null, titlesSearched: false, matchedBy: 'phone', more: true });
    if (result.ok) expect(result.rows.map((r) => r.reference)).toEqual(['BX-2', 'BX-1']);
    expect(lookupLeadsByMobile).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(M);
  });

  it('Leads: kind lead; Bitrix asked only after the database said ok with leadLookup', async () => {
    phoneReply = { data: okReply({ leads: [hit('lead', 101)], leadLookup: true }) };
    lookupLeadsByMobile.mockResolvedValue({ state: 'checked', leadIds: [lid(303), lid(101)], capped: false });
    leadRows = [lead(101), lead(303)];
    const result = await actions.searchLeadsAction(form(TYPED));
    expect(phoneCalls()).toEqual([['crm_search_phone', { p_phone: M, p_kind: 'lead', p_limit: 20 }]]);
    expect(order).toEqual(['database', 'bitrix']);
    expect(lookupLeadsByMobile).toHaveBeenCalledWith(expect.objectContaining({ supabase: expect.anything() }), M);
    expect(result).toMatchObject({ ok: true, kind: 'lead', query: '', matchedBy: 'phone', more: false, leadCheck: 'checked', nextAfter: null });
    if (result.ok) expect(result.rows.map((r) => r.reference)).toEqual(['BXL-303', 'BXL-101']);
    expect(runCrmSearch).not.toHaveBeenCalled();
  });

  it.each([
    ['switched_off', { data: { status: 'switched_off' } }],
    ['not_installed', { error: { code: 'PGRST202', message: 'missing' } }],
  ])('%s falls through to today\'s search, unchanged', async (_label, reply) => {
    phoneReply = reply;
    runCrmSearch.mockResolvedValue(textOutcome('9000000001'));
    const deals = await actions.searchDealsAction(form('9000000001'));
    expect(runCrmSearch).toHaveBeenCalledWith(expect.anything(), 'deal', '9000000001', null);
    expect(deals).toMatchObject({ ok: true, kind: 'deal', query: '9000000001', matchedBy: 'text', more: false });
    runCrmSearch.mockResolvedValue(textOutcome('9000000001'));
    const leads = await actions.searchLeadsAction(form('9000000001'));
    expect(leads).toMatchObject({ ok: true, kind: 'lead', matchedBy: 'text', leadCheck: 'not_needed' });
    expect(lookupLeadsByMobile).not.toHaveBeenCalled();
  });

  it('anything that is not a full mobile never reaches crm_search_phone', async () => {
    for (const q of ['BX-1', '10101', '1234567', '900000000', '90000 0000', '5000000001', 'Sharma family', '+91']) {
      runCrmSearch.mockResolvedValue(textOutcome(q));
      await actions.searchDealsAction(form(q));
      runCrmSearch.mockResolvedValue(textOutcome(q));
      await actions.searchLeadsAction(form(q));
    }
    expect(phoneCalls()).toHaveLength(0);
    expect(lookupLeadsByMobile).not.toHaveBeenCalled();
  });

  it('a person refused the Leads list is refused before any call, without the number', async () => {
    for (const roles of [['purchase'], ['flight'], ['visa'], ['purchase', 'sales'], []]) {
      requireStaff.mockResolvedValue(staffWith(roles));
      const result = await actions.searchLeadsAction(form(TYPED));
      expect(result).toMatchObject({ ok: false, kind: 'lead', code: 'not_authorized', query: '' });
    }
    expect(rpc).not.toHaveBeenCalled();
    expect(lookupLeadsByMobile).not.toHaveBeenCalled();
    // Words that are not a number are still kept, as today.
    await expect(actions.searchLeadsAction(form('BXL-12'))).resolves.toMatchObject({ query: 'BXL-12' });
  });

  it('rate_limited: PH-7 with whole minutes; query empty; no Bitrix', async () => {
    phoneReply = { data: { status: 'rate_limited', retryAfterSeconds: 1260 } };
    const deals = await actions.searchDealsAction(form(TYPED));
    expect(deals).toEqual({ ok: false, kind: 'deal', query: '', code: 'rate_limited', message: SEARCH_TEXT.phone.rateLimited(21), retryAfterMinutes: 21 });
    phoneReply = { data: { status: 'rate_limited', retryAfterSeconds: 1 } };
    const leads = await actions.searchLeadsAction(form(TYPED));
    expect(leads).toMatchObject({ ok: false, code: 'rate_limited', query: '', retryAfterMinutes: 1, message: 'Too many searches by mobile number. Try again in about 1 minute.' });
    expect(runCrmSearch).not.toHaveBeenCalled();
    expect(lookupLeadsByMobile).not.toHaveBeenCalled();
  });

  it.each([
    [{ error: { code: '42501', message: 'not_authorized' } }, 'not_authorized'],
    [{ error: { code: 'XX000', message: 'boom' } }, 'unexpected'],
    [{ error: { code: '22023', message: 'invalid_input', hint: 'phone' } }, 'unexpected'],
    [{ data: { status: 'ok' } }, 'unexpected'],
  ])('refusal %j is %s with an empty query, never today\'s search', async (reply, code) => {
    phoneReply = reply;
    expect(await actions.searchDealsAction(form(TYPED))).toMatchObject({ ok: false, code, query: '' });
    expect(await actions.searchLeadsAction(form(TYPED))).toMatchObject({ ok: false, code, query: '' });
    expect(runCrmSearch).not.toHaveBeenCalled();
    expect(lookupLeadsByMobile).not.toHaveBeenCalled();
  });

  it('leadLookup false: Bitrix is not asked; leadCheck not_needed', async () => {
    phoneReply = { data: okReply({ leads: [hit('lead', 101)], leadLookup: false }) };
    leadRows = [lead(101)];
    const result = await actions.searchLeadsAction(form(TYPED));
    expect(lookupLeadsByMobile).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, leadCheck: 'not_needed' });
  });

  it('Bitrix unavailable: the database Leads still show, leadCheck unavailable', async () => {
    phoneReply = { data: okReply({ leads: [hit('lead', 101)], leadLookup: true }) };
    lookupLeadsByMobile.mockResolvedValue({ state: 'unavailable' });
    leadRows = [lead(101)];
    const result = await actions.searchLeadsAction(form(TYPED));
    expect(result).toMatchObject({ ok: true, leadCheck: 'unavailable', more: false });
    if (result.ok) expect(result.rows.map((r) => r.reference)).toEqual(['BXL-101']);
  });
});

describe('Lead merge (T-U-6)', () => {
  it('database and Bitrix ids are merged, de-duplicated, highest Bitrix number first, cut at 20 with more', async () => {
    const dbLeads = Array.from({ length: 20 }, (_, i) => hit('lead', 100 + i));
    phoneReply = { data: okReply({ leads: dbLeads, leadLookup: true }) };
    lookupLeadsByMobile.mockResolvedValue({ state: 'checked', leadIds: [lid(900), lid(105), lid(901)], capped: false });
    leadRows = [...Array.from({ length: 20 }, (_, i) => lead(100 + i)), lead(900), lead(901)];
    const result = await actions.searchLeadsAction(form(TYPED));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rows).toHaveLength(20);
    expect(result.rows.slice(0, 3).map((r) => r.reference)).toEqual(['BXL-901', 'BXL-900', 'BXL-119']);
    expect(new Set(result.rows.map((r) => r.id)).size).toBe(20);
    expect(result.more).toBe(true);
    const read = calls.find((c) => c.table === 'crm_leads')!;
    expect((read.ops.find(([m]) => m === 'in')![1][1] as string[]).length).toBe(22);
  });

  it('more when the database said leadsMore, or Bitrix was capped', async () => {
    phoneReply = { data: okReply({ leads: [hit('lead', 101)], leadsMore: true, leadLookup: true }) };
    leadRows = [lead(101)];
    expect(await actions.searchLeadsAction(form(TYPED))).toMatchObject({ ok: true, more: true });
    phoneReply = { data: okReply({ leads: [], leadLookup: true }) };
    lookupLeadsByMobile.mockResolvedValue({ state: 'checked', leadIds: [lid(101)], capped: true });
    expect(await actions.searchLeadsAction(form(TYPED))).toMatchObject({ ok: true, more: true, leadCheck: 'checked' });
  });

  it('an id the person cannot read is dropped by the Leads read', async () => {
    phoneReply = { data: okReply({ leads: [], leadLookup: true }) };
    lookupLeadsByMobile.mockResolvedValue({ state: 'checked', leadIds: [lid(101), lid(202)], capped: false });
    leadRows = [lead(202)];
    const result = await actions.searchLeadsAction(form(TYPED));
    if (result.ok) expect(result.rows.map((r) => r.reference)).toEqual(['BXL-202']);
  });
});

describe('searchPhoneAction: the find box, both kinds, one count', () => {
  it('runs requireStaff first', async () => {
    requireStaff.mockRejectedValue(new Error('NEXT_REDIRECT'));
    await expect(actions.searchPhoneAction(form(TYPED))).rejects.toThrow('NEXT_REDIRECT');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('not a full mobile: invalid_number (MI-2) without any call', async () => {
    for (const q of ['900000000', 'BX-1', '10101', '', '5000000001']) {
      expect(await actions.searchPhoneAction(form(q))).toEqual({ ok: false, code: 'invalid_number', message: SEARCH_TEXT.phone.invalid });
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it('one database call with kind all; Deals and Leads rows; Bitrix after the database', async () => {
    phoneReply = { data: okReply({ deals: [hit('deal', 7)], leads: [hit('lead', 101)], dealsMore: true, leadLookup: true }) };
    lookupLeadsByMobile.mockResolvedValue({ state: 'checked', leadIds: [lid(303)], capped: false });
    dealRows = [deal(7)];
    leadRows = [lead(101), lead(303)];
    const result = await actions.searchPhoneAction(form(TYPED));
    expect(phoneCalls()).toEqual([['crm_search_phone', { p_phone: M, p_kind: 'all', p_limit: 20 }]]);
    expect(order).toEqual(['database', 'bitrix']);
    expect(result).toMatchObject({ ok: true, moreDeals: true, moreLeads: false, leadCheck: 'checked' });
    if (!result.ok) return;
    expect(result.deals.map((r) => r.reference)).toEqual(['BX-7']);
    expect(result.leads.map((r) => r.reference)).toEqual(['BXL-303', 'BXL-101']);
    expect(JSON.stringify(result)).not.toContain(M);
    expect(runCrmSearch).not.toHaveBeenCalled();
  });

  it('Bitrix unavailable (for example after its 3 s limit): Deals still shown, leadCheck unavailable', async () => {
    phoneReply = { data: okReply({ deals: [hit('deal', 7)], leadLookup: true }) };
    lookupLeadsByMobile.mockResolvedValue({ state: 'unavailable' });
    dealRows = [deal(7)];
    const result = await actions.searchPhoneAction(form(TYPED));
    expect(result).toMatchObject({ ok: true, leads: [], leadCheck: 'unavailable' });
    if (result.ok) expect(result.deals.map((r) => r.reference)).toEqual(['BX-7']);
  });

  it('desks (Purchase, Flight, Visa) get Deals only and never trigger Bitrix, whatever the reply says', async () => {
    for (const roles of [['purchase'], ['flight'], ['visa']]) {
      requireStaff.mockResolvedValue(staffWith(roles));
      phoneReply = { data: okReply({ deals: [hit('deal', 7)], leads: [hit('lead', 101)], leadLookup: true }) };
      dealRows = [deal(7)];
      leadRows = [lead(101)];
      const result = await actions.searchPhoneAction(form(TYPED));
      expect(result).toMatchObject({ ok: true, leads: [], moreLeads: false, leadCheck: 'not_needed' });
    }
    expect(lookupLeadsByMobile).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.table === 'crm_leads')).toHaveLength(0);
  });

  it.each([
    [{ data: { status: 'switched_off' } }, 'switched_off'],
    [{ error: { code: 'PGRST202', message: 'missing' } }, 'not_installed'],
    [{ error: { code: '42501', message: 'not_authorized' } }, 'not_authorized'],
    [{ error: { code: '22023', message: 'invalid_input', hint: 'phone' } }, 'invalid_number'],
    [{ error: { code: 'XX000', message: 'boom' } }, 'unexpected'],
  ])('%j is %s; no Bitrix', async (reply, code) => {
    phoneReply = reply;
    const result = await actions.searchPhoneAction(form(TYPED));
    expect(result).toMatchObject({ ok: false, code });
    expect(lookupLeadsByMobile).not.toHaveBeenCalled();
  });

  it('rate_limited carries whole minutes and PH-7', async () => {
    phoneReply = { data: { status: 'rate_limited', retryAfterSeconds: 61 } };
    expect(await actions.searchPhoneAction(form(TYPED))).toEqual({
      ok: false,
      code: 'rate_limited',
      message: SEARCH_TEXT.phone.rateLimited(2),
      retryAfterMinutes: 2,
    });
  });
});

describe('privacy: the number never leaves in a reply, a message or a log line', () => {
  it('no result echoes it and nothing is logged', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const replies = [
      { data: okReply({ deals: [hit('deal', 7)], leads: [hit('lead', 101)], leadLookup: true }) },
      { data: { status: 'rate_limited', retryAfterSeconds: 99 } },
      { error: { code: '42501', message: 'not_authorized' } },
      { error: { code: 'XX000', message: `boom ${M}` } },
      { data: 'garbage' },
    ];
    dealRows = [deal(7)];
    leadRows = [lead(101)];
    for (const reply of replies) {
      phoneReply = reply;
      for (const result of [
        await actions.searchDealsAction(form(TYPED)),
        await actions.searchLeadsAction(form(TYPED)),
        await actions.searchPhoneAction(form(TYPED)),
      ]) {
        const text = JSON.stringify(result);
        expect(text).not.toContain(M);
        expect(text).not.toContain('90000 00001');
      }
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    for (const spy of spies) spy.mockRestore();
  });
});
