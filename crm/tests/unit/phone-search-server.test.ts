import { describe, expect, it, vi } from 'vitest';
import { mapPhoneSearchError, parsePhoneSearchReply, runPhoneSearch } from '@/modules/search/server/crm-search-phone';
import { loadPhoneSearchEnabled } from '@/modules/search/server/phone-switch';

/*
 * Phone search wrapper (phone-search-contract.md 4.4, 4.5 and 7.2; test
 * T-U-2): strict parse of the database reply (fail closed), the error
 * mapping, never throws, and the number goes only into the rpc arguments.
 * Synthetic numbers only.
 */

const M = '9000000001';
const D1 = '20000000-0000-4000-8000-000000000001';
const D2 = '20000000-0000-4000-8000-000000000002';
const L1 = '10000000-0000-4000-8000-000000000001';

function ok(over: Record<string, unknown> = {}) {
  return {
    status: 'ok',
    deals: [
      { id: D1, reference: 'BX-10101' },
      { id: D2, reference: 'BX-10102' },
    ],
    leads: [{ id: L1, reference: 'BXL-20202' }],
    dealsMore: false,
    leadsMore: false,
    leadLookup: true,
    remaining: 29,
    ...over,
  };
}

type Reply = { data?: unknown; error?: { code?: string; message?: string; hint?: string | null } | null } | 'throw' | 'reject';
function fakeStaff(reply: Reply) {
  const calls: Array<{ fn: string; args: Record<string, unknown> | undefined }> = [];
  const supabase = {
    rpc(fn: string, args?: Record<string, unknown>) {
      calls.push({ fn, args });
      if (reply === 'throw') throw new Error(`network ${M}`);
      if (reply === 'reject') return Promise.reject(new Error(`network ${M}`));
      return Promise.resolve({ data: reply.data ?? null, error: reply.error ?? null });
    },
  };
  return { staff: { supabase } as never, calls };
}

describe('parsePhoneSearchReply (fail closed)', () => {
  it('copies hits key by key with their kind', () => {
    expect(parsePhoneSearchReply('all', ok())).toEqual({
      status: 'ok',
      deals: [
        { kind: 'deal', id: D1, reference: 'BX-10101' },
        { kind: 'deal', id: D2, reference: 'BX-10102' },
      ],
      leads: [{ kind: 'lead', id: L1, reference: 'BXL-20202' }],
      dealsMore: false,
      leadsMore: false,
      leadLookup: true,
      remaining: 29,
    });
  });

  it('switched_off and rate_limited are replies', () => {
    expect(parsePhoneSearchReply('all', { status: 'switched_off' })).toEqual({ status: 'switched_off' });
    expect(parsePhoneSearchReply('deal', { status: 'rate_limited', retryAfterSeconds: 1260 })).toEqual({ status: 'rate_limited', retryAfterSeconds: 1260 });
  });

  const hit = (i: number) => ({ id: `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`, reference: `BX-${i}` });
  it.each([
    ['an unknown status', { status: 'maybe' }],
    ['an extra key (strict)', ok({ phone: M })],
    ['an extra hit key (strict)', ok({ deals: [{ id: D1, reference: 'BX-1', mobile: M }] })],
    ['a duplicate Deal id', ok({ deals: [{ id: D1, reference: 'BX-1' }, { id: D1, reference: 'BX-2' }] })],
    ['a duplicate Lead id', ok({ leads: [{ id: L1, reference: 'BXL-1' }, { id: L1, reference: 'BXL-2' }] })],
    ['21 Deals (over maxHits)', ok({ deals: Array.from({ length: 21 }, (_, i) => hit(i + 1)) })],
    ['a bad id', ok({ deals: [{ id: 'x', reference: 'BX-1' }] })],
    ['an empty reference', ok({ deals: [{ id: D1, reference: '' }] })],
    ['remaining 30', ok({ remaining: 30 })],
    ['remaining -1', ok({ remaining: -1 })],
    ['remaining not whole', ok({ remaining: 1.5 })],
    ['a missing leadLookup', ok({ leadLookup: undefined })],
    ['retryAfterSeconds 0', { status: 'rate_limited', retryAfterSeconds: 0 }],
    ['retryAfterSeconds 3601', { status: 'rate_limited', retryAfterSeconds: 3601 }],
    ['switched_off with extra keys', { status: 'switched_off', remaining: 3 }],
    ['null', null],
    ['an array', []],
    ['a string', 'ok'],
  ])('fails closed on %s', (_label, data) => {
    expect(parsePhoneSearchReply('all', data)).toEqual({ status: 'unexpected' });
  });

  it('a kind not asked for must be empty (wrong kind fails closed)', () => {
    expect(parsePhoneSearchReply('deal', ok({ leadLookup: false }))).toEqual({ status: 'unexpected' });
    expect(parsePhoneSearchReply('deal', ok({ leads: [], leadsMore: true, leadLookup: false }))).toEqual({ status: 'unexpected' });
    expect(parsePhoneSearchReply('deal', ok({ leads: [], leadLookup: true }))).toEqual({ status: 'unexpected' });
    expect(parsePhoneSearchReply('lead', ok())).toEqual({ status: 'unexpected' });
    expect(parsePhoneSearchReply('deal', ok({ leads: [], leadLookup: false }))).toMatchObject({ status: 'ok', leads: [] });
    expect(parsePhoneSearchReply('lead', ok({ deals: [] }))).toMatchObject({ status: 'ok', deals: [] });
  });
});

describe('mapPhoneSearchError (contract 7.2)', () => {
  it.each([
    [{ code: 'PGRST202', message: 'Could not find the function' }, 'not_installed'],
    [{ code: '42883', message: 'function does not exist' }, 'not_installed'],
    [{ code: '42501', message: 'not_authorized' }, 'not_authorized'],
    [{ code: '22023', message: 'invalid_input', hint: 'phone' }, 'invalid_number'],
    [{ code: '22023', message: 'invalid_input', hint: 'kind' }, 'unexpected'],
    [{ code: '22023', message: 'invalid_input', hint: 'limit' }, 'unexpected'],
    [{ code: '22023', message: 'something else', hint: 'phone' }, 'unexpected'],
    [{ code: 'PGRST301', message: 'JWT expired' }, 'unexpected'],
    [{}, 'unexpected'],
  ] as const)('%j -> %s', (error, status) => {
    expect(mapPhoneSearchError(error)).toBe(status);
  });
});

describe('runPhoneSearch', () => {
  it('calls crm_search_phone once with the caller client, the ten digits, the kind and maxHits', async () => {
    const { staff, calls } = fakeStaff({ data: ok() });
    const out = await runPhoneSearch(staff, 'all', M);
    expect(calls).toEqual([{ fn: 'crm_search_phone', args: { p_phone: M, p_kind: 'all', p_limit: 20 } }]);
    expect(out).toMatchObject({ status: 'ok', remaining: 29, leadLookup: true });
  });

  it('a value that is not ten mobile digits, or a bad kind, never reaches the database', async () => {
    for (const bad of ['900000000', '+91 90000 00001', '5000000001', '', 9000000001 as never]) {
      const { staff, calls } = fakeStaff({ data: ok() });
      expect(await runPhoneSearch(staff, 'deal', bad)).toEqual({ status: 'invalid_number' });
      expect(calls).toHaveLength(0);
    }
    const { staff, calls } = fakeStaff({ data: ok() });
    expect(await runPhoneSearch(staff, 'contact' as never, M)).toEqual({ status: 'unexpected' });
    expect(calls).toHaveLength(0);
  });

  it('maps refusals and failures without throwing; no outcome carries the number', async () => {
    const cases: Array<[Reply, string]> = [
      [{ error: { code: 'PGRST202', message: 'missing' } }, 'not_installed'],
      [{ error: { code: '42501', message: 'not_authorized' } }, 'not_authorized'],
      [{ error: { code: '22023', message: 'invalid_input', hint: 'phone' } }, 'invalid_number'],
      [{ error: { code: 'XX000', message: 'boom' } }, 'unexpected'],
      [{ data: { wrong: true } }, 'unexpected'],
      ['throw', 'unexpected'],
      ['reject', 'unexpected'],
    ];
    for (const [reply, status] of cases) {
      const { staff } = fakeStaff(reply);
      const out = await runPhoneSearch(staff, 'lead', M);
      expect(out).toEqual({ status });
      expect(JSON.stringify(out)).not.toContain(M);
    }
  });
});

describe('loadPhoneSearchEnabled (phone-switch.ts)', () => {
  it('true only when the database answers true', async () => {
    const cases: Array<[Reply, boolean]> = [
      [{ data: true }, true],
      [{ data: false }, false],
      [{ data: 'true' }, false],
      [{ data: null }, false],
      [{ error: { code: 'PGRST202', message: 'missing' } }, false],
      [{ error: { code: '42501', message: 'not_authorized' } }, false],
      ['throw', false],
      ['reject', false],
    ];
    for (const [reply, enabled] of cases) {
      const { staff, calls } = fakeStaff(reply);
      expect(await loadPhoneSearchEnabled(staff)).toBe(enabled);
      expect(calls[0]?.fn).toBe('phone_search_enabled');
    }
  });

  it('never logs', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    await loadPhoneSearchEnabled(fakeStaff('throw').staff);
    await runPhoneSearch(fakeStaff('throw').staff, 'all', M);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    for (const spy of spies) spy.mockRestore();
  });
});
