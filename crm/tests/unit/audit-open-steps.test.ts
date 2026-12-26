import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AccountsDealDetail, BookingReviewView } from '@/modules/finance/contracts';

/**
 * Audit check (branch claude/bug-audit-tests): with "one approval per package"
 * and "one person per receipt" Off, can Accounts still approve a package, give
 * the hotel go-ahead and record a receipt from an open screen? The database
 * half (a hotel waits for the go-ahead while the first switch is Off) is in
 * tests/db/audit-findings-workflow.test.ts. Synthetic ids only.
 */

vi.mock('@/modules/identity/server/session', () => ({
  requireStaff: async () => ({ userId: 'a0000000-0000-4000-8000-000000000001', supabase: { rpc: vi.fn() } }),
}));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => ({}) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const { isHiddenArea } = await import('@/app/app/hidden-areas');
const { decideGoAheadAction } = await import('@/modules/procurement/server/actions');
const { ApproveReviewForm, RecordReceiptDrawer } = await import('@/views/finance-receipt-forms');

const action = async () => ({ status: 'idle' }) as never;
const booking = { bookingVersionId: 'b-1', versionNo: 1, canApprove: true, approveBlock: null, reviewRowVersion: 1 } as unknown as BookingReviewView;
const detail = { dealReference: 'SYN-1', dealTitle: 'Synthetic deal', modesAllowed: { bank_transfer: true } } as unknown as AccountsDealDetail;

const approve = (switchOn: boolean) => renderToStaticMarkup(createElement(ApproveReviewForm, { dealId: 'd-1', booking, action, switchOn }));
const record = (switchOn: boolean) => renderToStaticMarkup(createElement(RecordReceiptDrawer, { detail, action, switchOn }));
/** True when the markup has a button with this label that can be pressed. */
const usable = (html: string, label: string) =>
  [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/gs)].some(([, attrs, body]) =>
    body!.replace(/<[^>]*>/g, '').trim() === label && !/\sdisabled(=|\s|$)|aria-disabled="true"/.test(attrs!));

async function steps(on: boolean) {
  const goAhead = isHiddenArea('go_ahead') ? await decideGoAheadAction(null as never, new FormData()) : { ok: true };
  const approvePackage = usable(approve(on), 'Approve package');
  return {
    approvePackage,
    // With the switch On the package approval is the go-ahead of every hotel; Off, only the go-ahead screen gives it.
    hotelGoAhead: on ? approvePackage : (goAhead as { ok: boolean }).ok,
    recordReceipt: usable(record(on), 'Record receipt'),
  };
}

describe('the Accounts steps of a confirmed booking', () => {
  it('control: with both switches On every step has an open button', async () => {
    expect(await steps(true)).toEqual({ approvePackage: true, hotelGoAhead: true, recordReceipt: true });
  });
  it('today: with both switches Off no step can be done from an open screen', async () => {
    expect(await steps(false)).toEqual({ approvePackage: false, hotelGoAhead: false, recordReceipt: false });
  });
  it.fails('expected: with both switches Off the earlier way is still open', async () => {
    expect(await steps(false)).toEqual({ approvePackage: true, hotelGoAhead: true, recordReceipt: true });
  });
});
