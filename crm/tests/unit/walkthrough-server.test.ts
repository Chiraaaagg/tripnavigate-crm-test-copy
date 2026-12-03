import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireStaff = vi.fn();
vi.mock('@/modules/identity/server/session', () => ({ requireStaff: () => requireStaff() }));

import { rememberedWalkthrough } from '@/modules/walkthrough/resolve';
import { loadWalkthroughAction, markTourAction } from '@/modules/walkthrough/server/actions';
import { loadDueTour, loadWalkthrough, loadWalkthroughEnabled, parseWalkthroughState } from '@/modules/walkthrough/server/load';
import { acceptMarkInput, mapMarkError, markTour } from '@/modules/walkthrough/server/mark';
import { dueTourForPage, replayTourForPage } from '@/modules/walkthrough/contracts';
import { TOURS } from '@/modules/walkthrough/tours';

/*
 * Staff walkthrough server code (plan 5.2, 5.4): the reader fails closed (any
 * error or odd reply is Off), roles come from the session's memberships, the
 * mark accepts only a tour of the person's roles at its current version, the
 * action runs requireStaff() first, and nothing throws. Synthetic data only.
 */

type Reply = { data?: unknown; error?: { code?: string; message?: string; hint?: string | null } | null } | 'throw' | 'reject';

function fakeStaff(reply: Reply, roles: string[] = ['sales']) {
  const calls: Array<{ fn: string; args: Record<string, unknown> | undefined }> = [];
  const supabase = {
    rpc(fn: string, args?: Record<string, unknown>) {
      calls.push({ fn, args });
      if (reply === 'throw') throw new Error('network');
      if (reply === 'reject') return Promise.reject(new Error('network'));
      return Promise.resolve({ data: reply.data ?? null, error: reply.error ?? null });
    },
  };
  const access = {
    userId: 'a0000000-0000-4000-8000-000000000001',
    memberships: roles.map((roleCode) => ({ legalEntityId: 'e1', branchId: 'b1', roleCode })),
    rolePermissions: [],
    grants: [],
  };
  return { staff: { supabase, access } as never, calls };
}

const ON = (tours: unknown[] = [], over: Record<string, unknown> = {}) => ({ data: { enabled: true, dealsWorkFilters: true, intakePrompt: true, phoneSearch: true, tours, ...over } });

describe('parseWalkthroughState', () => {
  it('Off for anything that is not a full reply with enabled true (not answered: never remembered)', () => {
    const off = { answered: false, enabled: false, dealsWorkFilters: false, intakePrompt: false, phoneSearch: false, stored: [] };
    for (const data of [null, true, 'on', {}, { enabled: true }, { enabled: 'true', dealsWorkFilters: true, intakePrompt: true, tours: [] },
      { enabled: true, dealsWorkFilters: true, intakePrompt: true, tours: 'x' }, { enabled: false, dealsWorkFilters: true, intakePrompt: true, tours: [] },
      { enabled: true, dealsWorkFilters: true, intakePrompt: true, phoneSearch: true, tours: Array(9).fill({}) },
      { enabled: true, dealsWorkFilters: true, intakePrompt: true, tours: [] }]) {
      expect(parseWalkthroughState(data), JSON.stringify(data)).toEqual(off);
    }
  });

  it('keeps readable rows and drops an unreadable one (that tour counts as never seen)', () => {
    const good = { tourKey: 'sales', tourVersion: 1, state: 'later', laterCount: 1, laterThisSession: false };
    const r = parseWalkthroughState(ON([good, { ...good, tourKey: 'admin' }, { ...good, state: 'seen' }, { ...good, tourVersion: 0 }]).data);
    expect(r).toEqual({ answered: true, enabled: true, dealsWorkFilters: true, intakePrompt: true, phoneSearch: true, stored: [good] });
  });

  it('a readable reply with the switch Off is Off and answered (may be remembered for the sign-in)', () => {
    expect(parseWalkthroughState({ enabled: false, dealsWorkFilters: true, intakePrompt: false, phoneSearch: true, tours: [] })).toEqual({
      answered: true,
      enabled: false,
      dealsWorkFilters: false,
      intakePrompt: false,
      phoneSearch: false,
      stored: [],
    });
  });
});

describe('loadWalkthrough and the switch reader', () => {
  it('Off on an error, a missing function, a throw or a reject; one read named walkthrough_state', async () => {
    for (const reply of [{ error: { code: 'PGRST202' } }, { error: { code: '42501', message: 'not_authorized' } }, 'throw', 'reject', { data: null }] as Reply[]) {
      const { staff, calls } = fakeStaff(reply);
      expect(await loadWalkthroughEnabled(staff)).toBe(false);
      expect(await loadWalkthrough(staff)).toEqual({ enabled: false, tours: [], due: [], dueReasons: {} });
      expect(calls.every((c) => c.fn === 'walkthrough_state' && c.args === undefined)).toBe(true);
    }
  });

  it('answered: true after a real answer (On or Off), absent after an error', async () => {
    expect((await loadWalkthrough(fakeStaff(ON()).staff)).answered).toBe(true);
    expect(await loadWalkthrough(fakeStaff({ data: { enabled: false, dealsWorkFilters: false, intakePrompt: false, phoneSearch: false, tours: [] } }).staff)).toEqual({
      enabled: false,
      tours: [],
      due: [],
      dueReasons: {},
      answered: true,
    });
    expect('answered' in (await loadWalkthrough(fakeStaff({ error: { code: '40001' } }).staff))).toBe(false);
  });

  it('roles come from the session memberships: a Sales person gets the shared and Sales tours', async () => {
    const { staff } = fakeStaff(ON(), ['sales']);
    const w = await loadWalkthrough(staff);
    expect(w.tours.map((t) => t.key)).toEqual(['everyone', 'sales']);
    expect(w.due).toEqual(['everyone', 'sales']);
    expect(await loadDueTour(staff, '/app')).toMatchObject({ key: 'everyone', reason: 'first_time' });
    // The Sales tour waits for the shared tour.
    expect(await loadDueTour(staff, '/app/deals')).toBeNull();
  });

  it('the database facts pick the wording: work filters off drops Sales 1; Needs booking off picks its variant', async () => {
    const off = await loadWalkthrough(fakeStaff(ON([], { dealsWorkFilters: false }), ['sales']).staff);
    expect(off.tours.find((t) => t.key === 'sales')!.steps.map((s) => s.id)[0]).toBe('sales.2');
    const noNeeds = await loadWalkthrough(fakeStaff(ON([], { intakePrompt: false }), ['sales']).staff);
    expect(noNeeds.tours.find((t) => t.key === 'sales')!.steps[0]!.text).toBe(
      'Tap Drafts, Missing details or Returned to see only those Deals, one at a time. All deals you can see brings everything back.');
  });

  it('phone search Off (from the database reply) drops the mobile-number words; On keeps them', async () => {
    const off = await loadWalkthrough(fakeStaff(ON([], { phoneSearch: false }), ['sales', 'flight', 'visa']).staff);
    const step = (key: string, id: string) => off.tours.find((t) => t.key === key)!.steps.find((s) => s.id === id)!.text;
    expect(step('everyone', 'everyone.3')).toBe('Type a reference, Bitrix number, customer and trip. You see only what you may already open; numbers stay hidden.');
    expect(step('sales', 'sales.2')).toBe('Search by reference, Bitrix number, customer and trip.');
    expect(step('flight', 'flight.5')).toBe('Search by Deal, route, branch or colleague.');
    expect(step('visa', 'visa.5')).toBe('Search by Deal, country, branch or colleague.');
    const on = await loadWalkthrough(fakeStaff(ON(), ['sales']).staff);
    expect(on.tours.find((t) => t.key === 'sales')!.steps.find((s) => s.id === 'sales.2')!.text).toBe(
      "Search by reference, Bitrix number, customer and trip, or a customer's full mobile number.");
  });

  it('a Purchase person is told "Find a Deal" (no Leads)', async () => {
    const w = await loadWalkthrough(fakeStaff(ON(), ['purchase']).staff);
    expect(w.tours.find((t) => t.key === 'everyone')!.steps.find((s) => s.id === 'everyone.3')!.title).toBe('Find a Deal');
    expect(w.tours.map((t) => t.key)).toEqual(['everyone', 'purchase']);
  });
});

describe('markTour', () => {
  it('sends the key, version and state of a tour the person holds; answers the stored state', async () => {
    const { staff, calls } = fakeStaff({ data: { status: 'ok', changed: false, tourKey: 'everyone', tourVersion: 1, state: 'done', laterCount: 0 } });
    expect(await markTour(staff, { tourKey: 'everyone', tourVersion: TOURS.everyone.version, state: 'later' })).toEqual({ ok: true, state: 'done' });
    expect(calls).toEqual([{ fn: 'walkthrough_mark', args: { p_tour_key: 'everyone', p_tour_version: TOURS.everyone.version, p_state: 'later' } }]);
  });

  it('refuses before the database: another role, another version, a state outside the three words, an extra field', async () => {
    const { staff, calls } = fakeStaff({ data: { status: 'ok', state: 'done' } }, ['sales']);
    for (const input of [
      { tourKey: 'manager', tourVersion: TOURS.manager.version, state: 'done' },
      { tourKey: 'sales', tourVersion: TOURS.sales.version + 1, state: 'done' },
      { tourKey: 'sales', tourVersion: '1', state: 'done' },
      { tourKey: 'sales', tourVersion: TOURS.sales.version, state: 'started' },
      { tourKey: 'sales', tourVersion: TOURS.sales.version, state: 'done', userId: 'someone-else' },
      undefined,
      [],
    ]) {
      expect(await markTour(staff, input), JSON.stringify(input)).toEqual({ ok: false, code: 'invalid_input' });
    }
    expect(calls).toEqual([]);
    expect(acceptMarkInput(fakeStaff({}, ['visa', 'flight']).staff, { tourKey: 'flight', tourVersion: TOURS.flight.version, state: 'skipped' }))
      .toEqual({ tourKey: 'flight', tourVersion: TOURS.flight.version, state: 'skipped' });
  });

  it('maps every outcome to a code and never throws', async () => {
    const input = { tourKey: 'sales', tourVersion: TOURS.sales.version, state: 'done' };
    const cases: Array<[Reply, unknown]> = [
      [{ data: { status: 'switched_off' } }, { ok: false, code: 'switched_off' }],
      [{ error: { code: 'PGRST202' } }, { ok: false, code: 'not_installed' }],
      [{ error: { code: '42883' } }, { ok: false, code: 'not_installed' }],
      [{ error: { code: '42501', message: 'not_authorized' } }, { ok: false, code: 'not_authorized' }],
      [{ error: { code: '22023', message: 'invalid_input', hint: 'state' } }, { ok: false, code: 'invalid_input' }],
      [{ error: { code: '40001' } }, { ok: false, code: 'unexpected' }],
      [{ data: { status: 'ok', state: 'seen' } }, { ok: false, code: 'unexpected' }],
      [{ data: null }, { ok: false, code: 'unexpected' }],
      ['throw', { ok: false, code: 'unexpected' }],
      ['reject', { ok: false, code: 'unexpected' }],
    ];
    for (const [reply, result] of cases) expect(await markTour(fakeStaff(reply).staff, input), JSON.stringify(reply)).toEqual(result);
    expect(mapMarkError({})).toBe('unexpected');
  });
});

describe('markTourAction', () => {
  beforeEach(() => {
    requireStaff.mockReset();
  });

  it('runs requireStaff() first and marks under that session', async () => {
    const { staff, calls } = fakeStaff({ data: { status: 'ok', state: 'skipped' } });
    requireStaff.mockResolvedValue(staff);
    expect(await markTourAction({ tourKey: 'sales', tourVersion: TOURS.sales.version, state: 'skipped' })).toEqual({ ok: true, state: 'skipped' });
    expect(requireStaff).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.fn)).toEqual(['walkthrough_mark']);
  });

  it('nothing reaches the database when requireStaff() refuses (redirect)', async () => {
    const { calls } = fakeStaff({ data: { status: 'ok', state: 'done' } });
    requireStaff.mockRejectedValue(new Error('NEXT_REDIRECT'));
    await expect(markTourAction({ tourKey: 'sales', tourVersion: TOURS.sales.version, state: 'done' })).rejects.toThrow('NEXT_REDIRECT');
    expect(calls).toEqual([]);
  });
});

describe('loadWalkthroughAction ("Show me around" after a remembered "nothing to show")', () => {
  beforeEach(() => {
    requireStaff.mockReset();
  });

  it('runs requireStaff() first, then the one walkthrough read under that session', async () => {
    const { staff, calls } = fakeStaff(ON(), ['sales']);
    requireStaff.mockResolvedValue(staff);
    const w = await loadWalkthroughAction();
    expect(requireStaff).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.fn)).toEqual(['walkthrough_state']);
    expect(w.tours.map((t) => t.key)).toEqual(['everyone', 'sales']);
    expect(w.tours.every((t) => t.steps.length > 0)).toBe(true);
  });

  it('nothing is read when requireStaff() refuses', async () => {
    const { calls } = fakeStaff(ON());
    requireStaff.mockRejectedValue(new Error('NEXT_REDIRECT'));
    await expect(loadWalkthroughAction()).rejects.toThrow('NEXT_REDIRECT');
    expect(calls).toEqual([]);
  });
});

describe('rememberedWalkthrough (the frame with a remembered "nothing to show": no read)', () => {
  it('the tours the roles hold, with page and version and no steps; nothing due; never answered', () => {
    const w = rememberedWalkthrough(['sales', 'flight', 'viewer']);
    expect(w).toEqual({
      enabled: true,
      tours: [
        { key: 'everyone', version: TOURS.everyone.version, page: TOURS.everyone.page, steps: [] },
        { key: 'sales', version: TOURS.sales.version, page: TOURS.sales.page, steps: [] },
        { key: 'flight', version: TOURS.flight.version, page: TOURS.flight.page, steps: [] },
      ],
      due: [],
      dueReasons: {},
    });
    expect('answered' in w).toBe(false);
  });

  it('"Show me around" can still name its page: the role tour of this page, else the shared tour on Home', () => {
    const w = rememberedWalkthrough(['sales']);
    expect(replayTourForPage(w, '/app/deals')?.key).toBe('sales');
    expect(replayTourForPage(w, '/app/approvals')?.page).toBe('/app');
    expect(dueTourForPage(w, '/app')).toBeNull();
  });
});
