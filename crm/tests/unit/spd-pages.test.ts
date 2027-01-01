import { beforeEach, describe, expect, it, vi } from 'vitest';
import { draftView } from '@/app/preview/[state]/b11-fixtures';
import { countsToShow, createCountsStore, type MenuCountsInput } from '@/components/NavLinks';
import { bookingEntryHref } from '@/modules/deals/workspace';
import { BookingFormSchema } from '@/modules/fulfilment/b11-commands';
import { toBookingFormVM } from '@/modules/fulfilment/booking-form-vm';
import { BOOK_SECTIONS, type BookNowView } from '@/modules/fulfilment/contracts';

/*
 * Speed work (1 January 2027), parts A1, A2 and C:
 *   - "Continue booking" links to the step the overview would redirect to;
 *   - the booking form's reads start together, with the same answers as one
 *     after the other, and never for a person who holds only desk roles;
 *   - a draft save's re-render does not read the menu counts; the menu keeps
 *     its numbers, for the same viewer only.
 * Synthetic ids only.
 */

const headersMock = vi.fn();
const refresh = vi.fn();
vi.mock('next/headers', () => ({ headers: () => headersMock(), cookies: async () => ({ get: () => undefined }) }));
vi.mock('next/cache', () => ({ refresh: () => refresh(), revalidatePath: vi.fn() }));

const { refreshAfterDraftSave, isDraftSaveRender } = await import('@/modules/fulfilment/server/b11-results');
const { menuCountsFor, menuCountsViewer } = await import('@/app/app/shell-permissions');
const { loadBookNowWithRecord, BOOK_NOW_NOT_INSTALLED } = await import('@/modules/fulfilment/server/book-now');
const { loadBookingForm } = await import('@/modules/fulfilment/server/book-form-load');

const USER = 'a0000000-0000-4000-8000-000000000001';
const DEAL = 'd0000000-0000-4000-8000-000000000001';
const VERSION = '11111111-1111-4111-8111-111111111111';
const HASH = 'c'.repeat(64);

const formData = (version: unknown = { versionId: VERSION, versionNo: 1, status: 'draft', serviceType: 'package', rowVersion: 6, contentHash: HASH, updatedAt: '2026-10-11T08:31:00Z', updatedByName: 'Synthetic', confirmedAt: null }) => ({
  dealId: DEAL,
  canEdit: true,
  canConfirm: true,
  serviceItemsEnabled: true,
  visaPassportTasksEnabled: false,
  dealNotActive: false,
  version,
  trip: { destination: null, scope: null, start: null, end: null },
  contacts: null,
  billing: { status: 'none', prefillSource: null, rowVersion: 0 },
  travellers: [],
  items: [],
  evidence: [],
});

beforeEach(() => vi.clearAllMocks());

describe('"Continue booking" opens the same step as the overview redirect', () => {
  const check = (code: string, section: string, blocking = true) => ({ code, section, blocking, owner: 'sales', text: 'Synthetic', itemNos: [], travellerSeqs: [] });
  const codes = ['contact_missing', 'missing_acceptance_proof', 'billing_unverified', 'billing_incomplete', 'price_lines_missing', 'traveller_names_missing', 'hotel_nights_missing'];
  const lists = [
    [],
    ...BOOK_SECTIONS.flatMap((s) => codes.flatMap((c) => [[check(c, s)], [check(c, s, false)]])),
    [check('missing_acceptance_proof', 'payment'), check('contact_missing', 'customer')],
    // The same item twice: only the first counts, as in the form.
    [check('contact_missing', 'customer', false), check('contact_missing', 'customer', true)],
  ] as unknown as Array<BookNowView['checklist']>;

  it('for every checklist', () => {
    const form = BookingFormSchema.parse(formData());
    const steps = new Set<string>();
    for (const checklist of lists) {
      const view = draftView({ checklist });
      for (const commercialAllowed of [true, false]) {
        const { initialStep } = toBookingFormVM({ view, form, commercialAllowed, step: null, ownerText: null });
        expect(bookingEntryHref(DEAL, view)).toBe(`/app/deals/${DEAL}/book/${initialStep}`);
        steps.add(initialStep);
      }
    }
    expect([...steps].sort()).toEqual(['finish', 'stay', 'travellers']);
  });

  it('anything that is not an open draft, or a checklist that did not load, keeps the overview address', () => {
    const overview = `/app/deals/${DEAL}/book`;
    expect(bookingEntryHref(DEAL, null)).toBe(overview);
    expect(bookingEntryHref(DEAL, draftView({ version: null }))).toBe(overview);
    expect(bookingEntryHref(DEAL, draftView({ version: { ...draftView().version!, status: 'confirmed' } }))).toBe(overview);
    expect(bookingEntryHref(DEAL, draftView({ partsNotLoaded: ['checklist'] }))).toBe(overview);
  });
});

describe('the booking form reads', () => {
  const facts = { hotelName: null, city: null, checkIn: null, checkOut: null, rooms: null, roomType: null, mealPlan: null, adults: null, children: null, inclusions: null, specialRequests: null, purchaseBudgetPaise: null };
  // The same draft as formData(): nobody saved between the two reads.
  const version = { versionId: VERSION, versionNo: 1, status: 'draft', rowVersion: 6, contentHash: HASH, facts, confirmedAt: null, confirmedByName: null };
  const PANEL = { dealId: DEAL, canEdit: true, canConfirm: true, gate: { realBookingEnabled: false, environment: 'test' }, version, readiness: null, evidence: [], evidenceVisible: true, task: null };
  const PARTS = ['booking_panel', 'intake_checklist', 'deal_payment_claims', 'booking_version_history', 'bitrix_id_proof_copy_status'];
  type Reply = { data?: unknown; error?: { code: string; message: string } };

  function person(roleCodes: string[], replies: Record<string, Reply> = {}, deal: Reply = {}) {
    const calls: string[] = [];
    let release = () => undefined as void;
    const gate = new Promise<void>((done) => (release = () => done()));
    const all: Record<string, Reply> = { booking_form_get: { data: formData() }, booking_panel: { data: PANEL }, intake_checklist: { data: { items: [], canConfirm: false } }, booking_version_history: { data: [] }, ...replies };
    const rpc = vi.fn(async (fn: string) => {
      calls.push(fn);
      if (fn === 'booking_form_get') await gate;
      const r = all[fn] ?? { error: { code: 'PGRST202', message: 'Could not find the function' } };
      return { data: r.data ?? null, error: r.error ?? null };
    });
    const row = { id: DEAL, legal_entity_id: USER, branch_id: USER, owner_user_id: USER, reference: 'SYN-JOD-012', title: 'Synthetic', source_system: null, source_stage_id: null };
    const from = (table: string) => {
      calls.push(table);
      return table === 'deals'
        ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: 'data' in deal ? deal.data : row, error: deal.error ?? null }) }) }) }
        : { select: () => ({ eq: () => ({ is: async () => ({ data: [], error: null }) }) }) };
    };
    const memberships = roleCodes.map((roleCode) => ({ legalEntityId: USER, branchId: USER, roleCode }));
    const rolePermissions = [
      { roleCode: 'sales', permissionCode: 'deal.read', scope: 'own' },
      { roleCode: 'sales', permissionCode: 'deal.read_commercial', scope: 'own' },
    ];
    return { staff: { access: { userId: USER, memberships, rolePermissions, grants: [] }, supabase: { rpc, from } } as never, calls, release };
  }
  const settle = () => new Promise((done) => setTimeout(done, 0));
  const load = (p: ReturnType<typeof person>) => loadBookingForm(p.staff, DEAL, { step: null, ownerText: null });

  it('Sales: the Deal and every part start with booking_form_get; prices wait for the form and the Deal', async () => {
    const p = person(['sales']);
    const done = load(p);
    await settle();
    expect([...p.calls].sort()).toEqual(['booking_form_get', 'deals', 'deal_assignments', ...PARTS].sort());
    p.release();
    await done;
    expect(p.calls.at(-1)).toBe('booking_service_prices');
    expect(new Set(p.calls).size).toBe(p.calls.length);
  });

  it.each([['purchase'], ['flight'], ['visa']])('%s only: nothing but booking_form_get starts until it answers, and a refusal starts nothing more', async (role) => {
    const p = person([role], { booking_form_get: { error: { code: '42501', message: 'not_authorized' } } });
    const done = load(p);
    await settle();
    expect(p.calls).toEqual(['booking_form_get']);
    p.release();
    expect(await done).toBeNull();
    expect(p.calls).toEqual(['booking_form_get']);
  });

  it('no price read without commercial access or without a version', async () => {
    for (const p of [person(['manager']), person(['sales'], { booking_form_get: { data: formData(null) } })]) {
      p.release();
      await load(p);
      expect(p.calls).not.toContain('booking_service_prices');
    }
  });

  it('the same outcome as one after the other, for every failure', async () => {
    const timeout = { error: { code: '57014', message: 'timeout' } };
    const refused = { error: { code: '42501', message: 'not_authorized' } };
    const missing = { error: { code: 'PGRST202', message: 'Could not find the function' } };
    const cases: Array<[Record<string, Reply>, Reply]> = [
      [{}, {}],
      ...['booking_form_get', ...PARTS].flatMap((fn) => [timeout, refused, missing].map((r): [Record<string, Reply>, Reply] => [{ [fn]: r }, {}])),
      [{ booking_panel: timeout }, { data: null }],
      [{ booking_panel: timeout }, timeout],
      [{ booking_form_get: missing, booking_panel: timeout }, timeout],
      [{ booking_form_get: { data: null } }, timeout],
    ];
    const outcome = async (together: boolean, [replies, deal]: (typeof cases)[number]) => {
      const p = person(['sales'], replies, deal);
      p.release();
      return loadBookNowWithRecord(p.staff, DEAL, { together }).then(
        (value) => ({ value }),
        (error: Error) => ({ error: error.message }),
      );
    };
    for (const one of cases) expect(await outcome(true, one), JSON.stringify(one)).toEqual(await outcome(false, one));
    expect(await outcome(true, [{ booking_form_get: missing }, {}])).toEqual({ value: BOOK_NOW_NOT_INSTALLED });
  });
});

describe('the parts are read once more when somebody saved between the two reads', () => {
  const PANEL = { dealId: DEAL, canEdit: true, canConfirm: true, gate: { realBookingEnabled: false, environment: 'test' }, version: null, readiness: null, evidence: [], evidenceVisible: true, task: null };
  const PARTS = ['booking_panel', 'intake_checklist', 'deal_payment_claims', 'booking_version_history', 'bitrix_id_proof_copy_status'];
  const OLD = 'a'.repeat(64);
  const BASE = '22222222-2222-4222-8222-222222222222';
  const facts = { hotelName: null, city: null, checkIn: null, checkOut: null, rooms: null, roomType: null, mealPlan: null, adults: null, children: null, inclusions: null, specialRequests: null, purchaseBudgetPaise: null };
  const version = (contentHash: string, rowVersion: number, over: Record<string, unknown> = {}) => ({ versionId: VERSION, versionNo: 1, status: 'draft', rowVersion, contentHash, facts, confirmedAt: null, confirmedByName: null, ...over });
  const draftPanel = (contentHash: string, rowVersion = 6) => ({ ...PANEL, version: version(contentHash, rowVersion), readiness: { ready: false, issues: ['missing_acceptance_proof'], contentHash } });
  const revisionPanel = (contentHash: string, rowVersion = 6) => ({
    ...PANEL,
    version: version('b'.repeat(64), 3, { versionId: BASE, status: 'confirmed' }),
    revision: { versionId: VERSION, versionNo: 2, rowVersion, contentHash, changeClass: null },
  });
  type Reply = { data?: unknown; error?: { code: string; message: string } };

  /** booking_form_get always answers version 6 with HASH; booking_panel answers `panels` in order, then repeats the last. */
  async function run(panels: Reply[], together = true, form: Reply = { data: formData() }, checklists: Reply[] = [{ data: { items: [], canConfirm: false } }]) {
    const calls: string[] = [];
    const queue = [...panels];
    const lists = [...checklists];
    const rpc = async (fn: string) => {
      calls.push(fn);
      const replies: Record<string, () => Reply> = {
        booking_form_get: () => form,
        booking_panel: () => (queue.length > 1 ? queue.shift()! : queue[0]!),
        intake_checklist: () => (lists.length > 1 ? lists.shift()! : lists[0]!),
        booking_version_history: () => ({ data: [] }),
      };
      const r = replies[fn]?.() ?? { error: { code: 'PGRST202', message: 'Could not find the function' } };
      return { data: r.data ?? null, error: r.error ?? null };
    };
    const row = { id: DEAL, legal_entity_id: USER, branch_id: USER, owner_user_id: USER, reference: 'SYN-JOD-012', title: 'Synthetic', source_system: null, source_stage_id: null };
    const from = (table: string) =>
      table === 'deals'
        ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }) }
        : { select: () => ({ eq: () => ({ is: async () => ({ data: [], error: null }) }) }) };
    const staff = { access: { userId: USER, memberships: [], rolePermissions: [], grants: [] }, supabase: { rpc, from } } as never;
    const loaded = await loadBookNowWithRecord(staff, DEAL, { together }).then(
      (value) => value,
      (error: Error) => error.message,
    );
    return { loaded, times: PARTS.map((fn) => calls.filter((c) => c === fn).length) };
  }
  const ONCE = [1, 1, 1, 1, 1];
  const TWICE = [2, 2, 2, 2, 2];

  it.each([[true], [false]])('together %s: the same save is read once; another save is read twice and never a third time', async (together) => {
    expect((await run([{ data: draftPanel(HASH) }], together)).times).toEqual(ONCE);
    expect((await run([{ data: draftPanel(OLD, 5) }, { data: draftPanel(HASH) }], together)).times).toEqual(TWICE);
    expect((await run([{ data: draftPanel(OLD, 5) }], together)).times).toEqual(TWICE);
    // The content went back to what it was, but it is another save.
    expect((await run([{ data: draftPanel(HASH, 5) }, { data: draftPanel(HASH) }], together)).times).toEqual(TWICE);
  });

  it('a draft that changes an accepted booking is compared with the revision, not with the accepted version', async () => {
    expect((await run([{ data: revisionPanel(HASH) }])).times).toEqual(ONCE);
    expect((await run([{ data: revisionPanel(OLD, 5) }, { data: revisionPanel(HASH) }])).times).toEqual(TWICE);
  });

  const accepted = { versionId: VERSION, versionNo: 1, status: 'confirmed', serviceType: 'package', rowVersion: 6, contentHash: HASH, updatedAt: '2026-10-11T08:31:00Z', updatedByName: 'Synthetic', confirmedAt: '2026-10-11T08:31:00Z' };
  const acceptedPanel = { ...PANEL, version: version(HASH, 6, { status: 'confirmed' }) };

  it('the same state, or a panel without an answer, reads once', async () => {
    expect((await run([{ data: PANEL }], true, { data: formData(null) })).times).toEqual(ONCE);
    expect((await run([{ data: acceptedPanel }], true, { data: formData(accepted) })).times).toEqual(ONCE);
    // A person who also holds Purchase always gets null: nothing to compare, and the form still opens.
    const none = await run([{ data: null }]);
    expect(none.times).toEqual(ONCE);
    expect(none.loaded).toMatchObject({ form: { dealId: DEAL } });
  });

  it('a draft the panel does not name yet, or a booking accepted since, is another save', async () => {
    // The draft was started between the two reads: as the first version, or as a change to the accepted booking.
    expect((await run([{ data: PANEL }, { data: draftPanel(HASH) }])).times).toEqual(TWICE);
    expect((await run([{ data: { ...revisionPanel(HASH), revision: null } }, { data: revisionPanel(HASH) }])).times).toEqual(TWICE);
    // Accepted between the two reads: the same row version and hash, another status.
    expect((await run([{ data: draftPanel(HASH) }, { data: acceptedPanel }], true, { data: formData(accepted) })).times).toEqual(TWICE);
    expect((await run([{ data: revisionPanel(HASH) }, { data: acceptedPanel }], true, { data: formData(accepted) })).times).toEqual(TWICE);
    // Never a third time, also when the panel keeps naming no draft.
    expect((await run([{ data: PANEL }])).times).toEqual(TWICE);
  });

  it('the second answer is used; if it fails the first one stays; if access is gone nothing is shown', async () => {
    const fresh = await run([{ data: draftPanel(HASH) }]);
    expect((await run([{ data: draftPanel(OLD, 5) }, { data: draftPanel(HASH) }])).loaded).toEqual(fresh.loaded);
    const first = await run([{ data: draftPanel(OLD, 5) }]);
    const failed = await run([{ data: draftPanel(OLD, 5) }, { error: { code: '57014', message: 'timeout' } }]);
    expect(failed.loaded).toEqual(first.loaded);
    expect(failed.times[0]).toBe(2);
    expect((await run([{ data: draftPanel(OLD, 5) }, { error: { code: '42501', message: 'not_authorized' } }])).loaded).toBeNull();
    // booking_panel does not refuse a person whose role or read grant was removed: it answers null.
    expect((await run([{ data: draftPanel(OLD, 5) }, { data: null }])).loaded).toBeNull();
  });

  it('a part that fails in the second read is shown as not loaded, not with its answer from the other save', async () => {
    const list = { data: { items: [], canConfirm: false } };
    const { loaded, times } = await run([{ data: draftPanel(OLD, 5) }, { data: draftPanel(HASH) }], true, undefined, [list, { error: { code: '57014', message: 'timeout' } }]);
    expect(times).toEqual(TWICE);
    expect(loaded).toMatchObject({ view: { partsNotLoaded: ['checklist'] } });
  });
});

describe('the draft-save mark', () => {
  const request = (...names: string[]) => ({ has: (n: string) => names.includes(n) });

  it('only the request whose action saved a draft is marked', async () => {
    const saved = request('next-action');
    headersMock.mockResolvedValue(saved);
    expect(await isDraftSaveRender()).toBe(false);
    // A refusal (nothing said) refreshes the screen and is not marked.
    refreshAfterDraftSave();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await isDraftSaveRender()).toBe(false);
    refreshAfterDraftSave('keep_menu_counts');
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(await isDraftSaveRender()).toBe(true);
    headersMock.mockResolvedValue(request('next-action'));
    expect(await isDraftSaveRender()).toBe(false);
  });

  it('a form posted without the page script, or no request at all, is not one; the refresh still happens', async () => {
    headersMock.mockResolvedValue(request());
    refreshAfterDraftSave('keep_menu_counts');
    expect(await isDraftSaveRender()).toBe(false);
    headersMock.mockImplementation(() => {
      throw new Error('outside a request');
    });
    refreshAfterDraftSave('keep_menu_counts');
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(await isDraftSaveRender()).toBe(false);
  });
});

describe('menu counts: given, not read this time, none', () => {
  const member = (over: Record<string, string> = {}) => ({ legalEntityId: 'e1', branchId: 'b1', roleCode: 'visa', ...over });
  const rpc = vi.fn(async () => ({ data: null, error: { code: '57014', message: 'timeout' } }));
  const staff = (over: Record<string, unknown> = {}) => ({ userId: 'u1', sessionId: 's1', memberships: [member()], access: { userId: 'u1', memberships: [member()], rolePermissions: [], grants: [] }, supabase: { rpc }, ...over }) as never;
  const settle = () => new Promise((done) => setTimeout(done, 0));
  const A = { '/app/visa': 3 } as never;
  const B = { '/app/visa': 4 } as never;

  it('a draft save reads nothing; every other render reads, and a failed read is never "not read"', async () => {
    expect(menuCountsFor(staff(), [], true)).toEqual({ state: 'not_read', viewer: menuCountsViewer(staff(), []) });
    expect(rpc).not.toHaveBeenCalled();
    const read = menuCountsFor(staff(), [], false);
    expect(read.state).toBe('read');
    expect(rpc).toHaveBeenCalled();
    if (read.state === 'read') expect(Object.values(await read.counts)).toContain('unknown');
  });

  it('without a sign-in id the counts are always read, under a tag nothing else has', () => {
    const one = menuCountsFor(staff({ sessionId: undefined }), [], true);
    const two = menuCountsFor(staff({ sessionId: undefined }), [], true);
    expect([one.state, two.state]).toEqual(['read', 'read']);
    expect(one.viewer).not.toBe(two.viewer);
  });

  it('the tag changes with the person, sign-in, role, branch, company and finance companies, not with their order', () => {
    const two = [member(), member({ roleCode: 'sales' })];
    const tags = [
      menuCountsViewer(staff(), []),
      menuCountsViewer(staff({ userId: 'u2' }), []),
      menuCountsViewer(staff({ sessionId: 's2' }), []),
      menuCountsViewer(staff({ memberships: [member({ roleCode: 'sales' })] }), []),
      menuCountsViewer(staff({ memberships: [member({ branchId: 'b2' })] }), []),
      menuCountsViewer(staff({ memberships: [member({ legalEntityId: 'e2' })] }), []),
      menuCountsViewer(staff({ memberships: two }), []),
      menuCountsViewer(staff(), ['e1']),
    ];
    expect(new Set(tags).size).toBe(tags.length);
    expect(menuCountsViewer(staff({ memberships: [...two].reverse() }), [])).toBe(tags[6]);
    expect(tags.join()).not.toMatch(/u1|s1/);
  });

  it('what is shown: given = as given; not read = kept for the same viewer only; none = cleared', () => {
    const held = { viewer: 'v1', counts: A };
    expect(countsToShow(B as MenuCountsInput, held)).toEqual(B);
    expect(countsToShow({ state: 'not_read', viewer: 'v1' }, held)).toEqual(A);
    expect(countsToShow({ state: 'not_read', viewer: 'v2' }, held)).toEqual({});
    expect(countsToShow({ state: 'not_read', viewer: 'v1' }, null)).toEqual({});
    expect(countsToShow({ state: 'read', viewer: 'v2', counts: new Promise(() => undefined) }, held)).toEqual({});
    expect(countsToShow(undefined, held)).toEqual({});
  });

  it('kept numbers are replaced by the next read; an older or failed read never replaces a newer one', async () => {
    const store = createCountsStore();
    const changed = vi.fn();
    store.subscribe(changed);
    let slow: (counts: never) => void = () => undefined;
    store.follow({ state: 'read', viewer: 'v1', counts: new Promise<never>((done) => (slow = done)) });
    const next = { state: 'read' as const, viewer: 'v1', counts: Promise.resolve(A) };
    store.follow(next);
    store.follow(next);
    await settle();
    expect(store.get()?.counts).toEqual(A);
    slow(B);
    await settle();
    expect(store.get()?.counts).toEqual(A);
    store.follow({ state: 'read', viewer: 'v1', counts: Promise.reject(new Error('failed')) });
    await settle();
    expect(store.get()?.counts).toEqual(A);
    store.follow({ state: 'read', viewer: 'v1', counts: Promise.resolve(B) });
    await settle();
    expect(store.get()?.counts).toEqual(B);
    expect(changed).toHaveBeenCalledTimes(2);
  });
});
