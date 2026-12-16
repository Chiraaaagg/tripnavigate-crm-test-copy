import { describe, expect, it } from 'vitest';
import { NOTICE_LINK_KINDS, NOTICE_RESOLVED_REASONS, noticeText, type NoticeItemDTO } from '@/modules/notices/contracts';
import { noticeHref } from '@/modules/notices/href';
import { PA_NOTICE_TEXT } from '@/modules/payment-approval/contracts';

/*
 * Payment approval (contract batch 3, sections 7.2, 8.6 and 10.3): notice
 * wording for supplier payment requests and bank details, and the new
 * "supplier" link kind (bank details to check open the supplier's bank
 * details card). Synthetic values only.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const text = (kind: string, params: Record<string, string>) => noticeText({ kind, params, dealReference: 'SYN-UDR-301', department: null } as never);

describe('8.6 wording', () => {
  it('payment_to_approve is unchanged', () => {
    expect(text('payment_to_approve', { refNo: 'SP-2026-000123' })).toBe('Payment request SP-2026-000123 waiting for approval');
  });

  it('payment_to_record: Accounts pays from the bank, then records it', () => {
    expect(text('payment_to_record', { refNo: 'SP-2026-000123' })).toBe('Payment request SP-2026-000123 approved. Pay the supplier, then record it.');
    expect(PA_NOTICE_TEXT.paymentToRecord('SP-2026-000123')).toBe('Payment request SP-2026-000123 approved. Pay the supplier, then record it.');
  });

  it('payment_decided gains "paid"; approved and returned stay', () => {
    expect(text('payment_decided', { refNo: 'SP-2026-000123', status: 'paid' })).toBe('Payment request SP-2026-000123 paid');
    expect(text('payment_decided', { refNo: 'SP-2026-000123', status: 'approved' })).toBe('Payment request SP-2026-000123 approved');
    expect(text('payment_decided', { refNo: 'SP-2026-000123', status: 'returned' })).toBe('Payment request SP-2026-000123 returned');
  });

  it('bank_details_to_approve: "Supplier bank details to check", and the on-hold variant', () => {
    expect(text('bank_details_to_approve', {})).toBe('Supplier bank details to check');
    expect(text('bank_details_to_approve', { status: 'on_hold' })).toBe('Supplier bank details to check. A payment is waiting.');
  });

  it('no em dash in the new wording', () => {
    for (const s of [text('payment_to_record', { refNo: 'SP-2026-000123' }), text('bank_details_to_approve', { status: 'on_hold' })]) expect(s).not.toContain('—');
  });
});

describe('link kind "supplier"', () => {
  it('is a link kind; batch 1’s "area_closed" resolved reason is kept', () => {
    expect(NOTICE_LINK_KINDS).toContain('supplier');
    expect(NOTICE_RESOLVED_REASONS).toContain('area_closed');
  });

  it('opens the supplier’s Details tab at the bank details card', () => {
    const item = { kind: 'bank_details_to_approve', dealId: null, taskId: null, department: null, link: { kind: 'supplier', id: uuid(7) } } as unknown as NoticeItemDTO;
    expect(noticeHref(item as never)).toBe(`/app/purchase/suppliers/${uuid(7)}?tab=details#bank-details`);
  });
});
