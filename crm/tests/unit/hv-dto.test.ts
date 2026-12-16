import { describe, expect, it } from 'vitest';
import { HV_GATE_CODES } from '@/modules/customer-messages/contracts';
import { DealHotelVoucherSendResultSchema, DealHotelVouchersSchema } from '@/modules/customer-messages/dto';

/*
 * Hotel voucher sent by Sales (issues batch 6, item 25): the allowlist parse
 * of public.deal_hotel_vouchers and public.deal_hotel_voucher_send
 * (customer-messages/dto.ts). Unknown keys (and so any amount the database
 * might add later) never reach the Deal page; sentAt is null when absent.
 * Synthetic data only.
 */

const TASK = '44444444-4444-4444-8444-444444444441';
const EV = '55555555-5555-4555-8555-555555555551';

const hotel = (over: Record<string, unknown> = {}) => ({
  taskId: TASK, itemNo: 1, hotelName: 'Test Resort', checkIn: '2026-12-10', checkOut: '2026-12-13', taskStatus: 'supplier_confirmed',
  voucher: { evidenceId: EV, fileName: 'voucher.pdf', readyAt: '2026-12-17T10:00:00.000+05:30', readyByName: 'Sample Purchase (synthetic)' },
  message: { email: 'not_sent', whatsapp: 'off' },
  sentAt: null,
  ...over,
});
const read = (over: Record<string, unknown> = {}) => ({ switchOn: true, canSend: true, gate: null, hotels: [hotel()], ...over });

describe('DealHotelVouchersSchema', () => {
  it('parses the read; sentAt kept when present, null when absent', () => {
    const parsed = DealHotelVouchersSchema.parse(read({ hotels: [hotel({ sentAt: '2026-12-18T04:30:00+00:00' }), hotel({ taskId: '44444444-4444-4444-8444-444444444442', sentAt: undefined, voucher: null, message: null })] }));
    expect(parsed.hotels[0]!.sentAt).toBe('2026-12-18T04:30:00+00:00');
    expect(parsed.hotels[1]!.sentAt).toBeNull();
    expect(parsed.hotels[1]!.voucher).toBeNull();
  });

  it('drops unknown keys, an amount included', () => {
    const parsed = DealHotelVouchersSchema.parse(read({ balancePaise: '9123457', hotels: [hotel({ sellingPaise: '7777700' })] }));
    expect(JSON.stringify(parsed)).not.toMatch(/Paise|9123457|7777700/);
    expect(Object.keys(parsed).sort()).toEqual(['canSend', 'gate', 'hotels', 'switchOn']);
    expect(Object.keys(parsed.hotels[0]!).sort()).toEqual(['checkIn', 'checkOut', 'hotelName', 'itemNo', 'message', 'sentAt', 'taskId', 'taskStatus', 'voucher']);
  });

  it('every gate code parses; an unknown code, send state or task status is refused', () => {
    for (const g of [...HV_GATE_CODES, null]) expect(DealHotelVouchersSchema.parse(read({ gate: g })).gate).toBe(g);
    expect(DealHotelVouchersSchema.safeParse(read({ gate: 'paid' })).success).toBe(false);
    expect(DealHotelVouchersSchema.safeParse(read({ hotels: [hotel({ message: { email: 'delivered', whatsapp: 'off' } })] })).success).toBe(false);
    expect(DealHotelVouchersSchema.safeParse(read({ hotels: [hotel({ taskStatus: 'cancelled' })] })).success).toBe(false);
    expect(DealHotelVouchersSchema.safeParse(read({ hotels: [hotel({ checkIn: '10/12/2026' })] })).success).toBe(false);
  });

  it('caps the list at 50 hotels', () => {
    const many = Array.from({ length: 51 }, (_, i) => hotel({ taskId: `44444444-4444-4444-8444-${String(i).padStart(12, '0')}` }));
    expect(DealHotelVouchersSchema.safeParse(read({ hotels: many })).success).toBe(false);
  });
});

describe('DealHotelVoucherSendResultSchema', () => {
  it('parses the three outcomes and refuses anything else', () => {
    expect(DealHotelVoucherSendResultSchema.parse({ outcome: 'queued', queued: 2, reason: null })).toEqual({ outcome: 'queued', queued: 2, skipped: 0, stopped: 0, reason: null });
    expect(DealHotelVoucherSendResultSchema.parse({ outcome: 'nothing_queued', queued: 0, reason: 'already_sent' }).reason).toBe('already_sent');
    expect(DealHotelVoucherSendResultSchema.parse({ outcome: 'nothing_queued', queued: 0, reason: 'message_off' }).reason).toBe('message_off');
    expect(DealHotelVoucherSendResultSchema.parse({ outcome: 'nothing_queued', queued: 0, skipped: 1, stopped: 0, reason: 'not_deliverable' }).reason).toBe('not_deliverable');
    expect(DealHotelVoucherSendResultSchema.parse({ outcome: 'nothing_queued', queued: 0, skipped: 0, stopped: 0, reason: 'failed' }).reason).toBe('failed');
    expect(DealHotelVoucherSendResultSchema.safeParse({ outcome: 'sent', queued: 1, reason: null }).success).toBe(false);
    expect(DealHotelVoucherSendResultSchema.safeParse({ outcome: 'queued', queued: -1, reason: null }).success).toBe(false);
  });
});
