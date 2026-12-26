import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rupeesToPaise } from '@/lib/money';
import { FINANCE_FIELD as F, istToday } from '@/modules/finance/forms';
import { toDealSnapshot } from '@/modules/integration/bitrix/deal';
import { BOOKING_NOTES_MAX, DEAL_TRIP_FACT_CODES, toContactSnapshot, toDealTripFacts } from '@/modules/integration/bitrix/trip-facts';
import { holds } from '../helpers/audit-props';

/*
 * Audit, first round: findings that are reproduced and not repaired. Each has
 * one test that shows today's result and one `it.fails` test that states the
 * expected result; when a repair lands, the `it.fails` test starts to pass,
 * vitest reports it, and the marker is removed. Synthetic values only.
 */

const requireStaff = vi.fn();
const rpc = vi.fn();
const upload = vi.fn();
vi.mock('@/modules/identity/server/session', () => ({ requireStaff: () => requireStaff(), staffForAction: () => requireStaff(), SESSION_ENDED: Symbol('session_ended') }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), refresh: vi.fn() }));
vi.mock('@/lib/hidden-gate', () => ({ refuseIfHidden: () => null, assertAreaOpen: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => ({ storage: { from: () => ({ upload: (...a: unknown[]) => upload(...a) }) } }) }));
vi.mock('@/app/app/accounts/deals/[id]/dc-switches', () => ({ loadDcAccountsSwitches: vi.fn() }));
const { recordDepositAction } = await import('@/modules/finance/server/actions');

describe('M-02: comma grouping of a typed amount (owner decision D4: "optional correct comma grouping")', () => {
  /** Indian (last group 3, others 2) or western (all groups 3), first group without a leading zero. */
  const CORRECT = /^(\d+|[1-9]\d{0,1}(,\d{2})*,\d{3}|[1-9]\d{0,2}(,\d{3})+)(\.\d{1,2})?$/;

  it('today: a short last group is read as a smaller amount', () => {
    expect(['10,00', '1,50', '12,34', '1,234,56', '00,100'].map((t) => rupeesToPaise(t))).toEqual(['100000', '15000', '123400', '12345600', '10000']);
  });

  it('correct Indian and western grouping is accepted (must stay true after a repair)', () => {
    expect(['12,50,000', '1,250,000', '1,23,456.5', '999', '1,000'].map((t) => rupeesToPaise(t))).toEqual(['125000000', '125000000', '12345650', '99900', '100000']);
  });

  it.fails('expected: an amount with commas is accepted only when its grouping is Indian or western', async () => {
    const typed = fc.array(fc.stringMatching(/^\d{1,3}$/), { minLength: 2, maxLength: 4 }).map((g) => g.join(','));
    await holds('M-02.grouping', 9002, 500, fc.property(typed, (t) => {
      if (typeof rupeesToPaise(t) === 'string') expect(CORRECT.test(t), `accepted "${t}"`).toBe(true);
    }));
  });
});

describe('T-01: a long Bitrix text is cut between the two halves of one character', () => {
  const notes = (s: string) => toDealTripFacts({ [DEAL_TRIP_FACT_CODES.bookingNotes]: s }).bookingNotes ?? '';
  const face = String.fromCodePoint(0x1f600);

  it('today: an emoji on the limit leaves half a character in the notes, the Deal title and the contact name', () => {
    expect(notes('a'.repeat(BOOKING_NOTES_MAX - 1) + face).isWellFormed()).toBe(false);
    expect(toDealSnapshot({ TITLE: 'a'.repeat(999) + face }).title.isWellFormed()).toBe(false);
    expect(toContactSnapshot({ ID: '1', NAME: 'a'.repeat(199) + face })?.name?.isWellFormed()).toBe(false);
  });

  it.fails('expected: well-formed text stays well-formed after the cut', async () => {
    const text = fc.tuple(fc.integer({ min: BOOKING_NOTES_MAX - 4, max: BOOKING_NOTES_MAX + 1 }), fc.string({ unit: 'grapheme', minLength: 1, maxLength: 4 })).map(([n, tail]) => 'a'.repeat(n) + tail);
    await holds('T-01.cut', 9001, 500, fc.property(text, (s) => {
      expect(notes(s).isWellFormed()).toBe(true);
    }));
  });
});

describe('M-05: cash deposit sent again after an unknown outcome', () => {
  const REQUEST = '77777777-7777-4777-8777-777777777777';
  const EVIDENCE = 'f0000000-0000-4000-8000-000000000001';
  /** The slip row and the deposit, with the state rules of finance_evidence_begin / finish / remove. */
  let slip: { status: 'pending_upload' | 'stored' | 'failed' | 'removed' } | null;
  let deposits: number;
  let loseNext: 'before' | null;

  beforeEach(() => {
    slip = null;
    deposits = 0;
    loseNext = 'before';
    let objects = 0;
    upload.mockImplementation(async () => ((objects += 1) > 1 ? { error: { message: 'The resource already exists' } } : { error: null }));
    requireStaff.mockResolvedValue({ userId: 'a0000000-0000-4000-8000-000000000001', supabase: { rpc }, access: { memberships: [], rolePermissions: [], grants: [] } });
    const data = (d: unknown) => ({ data: d, error: null });
    const wrongState = { data: null, error: { code: '55000', message: 'wrong_state' } };
    rpc.mockImplementation(async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'finance_evidence_begin') {
        const outcome = slip ? 'existing' : 'created';
        slip ??= { status: 'pending_upload' };
        return data({ outcome, id: EVIDENCE, objectPath: [EVIDENCE, EVIDENCE, EVIDENCE].join('/') });
      }
      if (fn === 'finance_evidence_finish') {
        const want = args.p_ok ? 'stored' : 'failed';
        if (slip!.status === want) return data({ outcome: 'existing', id: EVIDENCE, status: want });
        if (slip!.status !== 'pending_upload') return wrongState;
        slip!.status = want;
        return data({ outcome: 'updated', id: EVIDENCE, status: want });
      }
      if (fn === 'finance_evidence_remove') {
        slip!.status = 'removed';
        return data({ outcome: 'updated', id: EVIDENCE, status: 'removed' });
      }
      if (fn === 'cash_deposit_record') {
        if (loseNext) {
          loseNext = null;
          return { data: null, error: { code: '', message: 'TypeError: fetch failed' } };
        }
        if (slip!.status !== 'stored') return wrongState;
        deposits += 1;
        return data({ outcome: 'created', id: 'c0000000-0000-4000-8000-000000000009', depositNo: 'D-2026-12-000001', status: 'recorded' });
      }
      throw new Error(`unexpected rpc ${fn}`);
    });
  });

  const form = () => {
    const fd = new FormData();
    fd.set(F.branchId, 'b0000000-0000-4000-8000-000000000001');
    fd.set(F.requestId, REQUEST);
    fd.append(F.receiptIds, 'e0000000-0000-4000-8000-000000000001');
    fd.set(F.depositedOn, istToday());
    fd.set(F.bankReference, 'SLIP 001');
    fd.append(F.file, new Blob(['%PDF-1.4 synthetic slip'], { type: 'application/pdf' }), 'slip.pdf');
    return fd;
  };
  const send = () => recordDepositAction(null, form()).then((r) => r.status, () => 'unknown');

  it('today: the slip was discarded, so the same form never succeeds again; nothing is recorded twice', async () => {
    expect([await send(), await send(), await send()]).toEqual(['unknown', 'unknown', 'unknown']);
    expect(slip?.status).toBe('removed');
    expect(rpc.mock.calls.filter(([fn]) => fn === 'cash_deposit_record')).toHaveLength(1);
    expect(deposits).toBe(0);
  });

  it.fails('expected: sending the same form again records the deposit once', async () => {
    await send();
    expect(await send()).toBe('ok');
    expect(deposits).toBe(1);
  });
});
