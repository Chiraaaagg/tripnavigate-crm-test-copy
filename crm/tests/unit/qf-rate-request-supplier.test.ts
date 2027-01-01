import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PROCUREMENT_ERROR_TEXT, RATE_REQUEST_FIELD_TEXT, RATE_REQUEST_TEXT, type SupplierChoice } from '@/modules/procurement/contracts';
import { parseRateRequestForm, rateRequestRefusedField } from '@/modules/procurement/forms';

/**
 * Issues batch 1, item 13b (live bug, 16 December 2026): "Ask for rates" on a
 * task whose service has no active supplier opened with "Supplier: Not
 * chosen", and "Mark as sent" failed with the general "Some details aren't
 * valid". Now the parse and the action name the refused field (supplier, To,
 * Cc, subject, message), and the drawer keeps "Mark as sent" / "Send"
 * unusable with the reason when there is no supplier. Synthetic ids only.
 */

const requireStaff = vi.fn();
const rpc = vi.fn();
const revalidatePath = vi.fn();
const refresh = vi.fn();

vi.mock('@/modules/identity/server/session', () => ({ requireStaff: () => requireStaff() }));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => ({}) }));
vi.mock('next/cache', () => ({ revalidatePath: (p: string) => revalidatePath(p), refresh: () => refresh() }));

const actions = await import('@/modules/procurement/server/actions');
const { initialSupplierId, recordBlockedReason, RecordButton, NoSupplierNotice, OnlySupplierRefusedNotice } = await import('@/views/purchase/email-drawer');

const USER = 'a0000000-0000-4000-8000-000000000001';
const TASK = '11111111-1111-4111-8111-111111111111';
const SUPPLIER = '33333333-3333-4333-8333-333333333333';
const OTHER = '55555555-5555-4555-8555-555555555555';
const REQUEST = '44444444-4444-4444-8444-444444444444';
const EMAIL = '66666666-6666-4666-8666-666666666666';

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

const filled = (over: Record<string, string> = {}) => ({
  taskId: TASK,
  supplierId: SUPPLIER,
  requestId: REQUEST,
  to: 'desk@synthetic-hotel.example',
  cc: '',
  subject: 'Rate request · SYN-JOD-547 · Synthetic Hotel · 8–11 Dec 2026',
  body: 'Dear Reservations team,\n\nPlease share your best rate (synthetic).',
  ...over,
});

describe('parseRateRequestForm names the refused field', () => {
  it('accepts a complete form with a supplier', () => {
    const parsed = parseRateRequestForm(form(filled({ cc: 'a@synthetic.example, b@synthetic.example' })));
    expect(parsed).toEqual({
      ok: true,
      value: {
        taskId: TASK,
        supplierId: SUPPLIER,
        requestId: REQUEST,
        to: 'desk@synthetic-hotel.example',
        cc: ['a@synthetic.example', 'b@synthetic.example'],
        subject: 'Rate request · SYN-JOD-547 · Synthetic Hotel · 8–11 Dec 2026',
        body: 'Dear Reservations team,\n\nPlease share your best rate (synthetic).',
      },
    });
  });

  it('no supplier (the live case) and a malformed supplier are refused as the supplier field', () => {
    expect(parseRateRequestForm(form(filled({ supplierId: '' })))).toEqual({ ok: false, field: 'supplierId' });
    expect(parseRateRequestForm(form(filled({ supplierId: 'not-an-id' })))).toEqual({ ok: false, field: 'supplierId' });
    const fd = form(filled());
    fd.delete('supplierId');
    expect(parseRateRequestForm(fd)).toEqual({ ok: false, field: 'supplierId' });
  });

  it('the supplier is named first, even when To is also wrong', () => {
    expect(parseRateRequestForm(form(filled({ supplierId: '', to: 'name@hotel' })))).toEqual({ ok: false, field: 'supplierId' });
  });

  it('names To, Cc, subject and message in form order', () => {
    expect(parseRateRequestForm(form(filled({ to: '' })))).toEqual({ ok: false, field: 'to' });
    expect(parseRateRequestForm(form(filled({ to: 'name@hotel' })))).toEqual({ ok: false, field: 'to' });
    expect(parseRateRequestForm(form(filled({ cc: 'ok@synthetic.example, nope' })))).toEqual({ ok: false, field: 'cc' });
    const eleven = Array.from({ length: 11 }, (_, i) => `cc${i}@synthetic.example`).join(',');
    expect(parseRateRequestForm(form(filled({ cc: eleven })))).toEqual({ ok: false, field: 'cc' });
    expect(parseRateRequestForm(form(filled({ subject: '   ' })))).toEqual({ ok: false, field: 'subject' });
    expect(parseRateRequestForm(form(filled({ subject: 'x'.repeat(301) })))).toEqual({ ok: false, field: 'subject' });
    expect(parseRateRequestForm(form(filled({ body: '' })))).toEqual({ ok: false, field: 'body' });
  });

  it('a missing task or request id (set by the page, not typed) names no field', () => {
    expect(parseRateRequestForm(form(filled({ taskId: '' })))).toEqual({ ok: false });
    expect(parseRateRequestForm(form(filled({ requestId: 'x' })))).toEqual({ ok: false });
  });
});

describe('recordRateRequestAction refusals say what to fix', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireStaff.mockResolvedValue({ userId: USER, email: 'purchase@synthetic.example', supabase: { rpc } });
  });

  it('no supplier: names the supplier, keeps what was typed and never calls the database', async () => {
    const result = await actions.recordRateRequestAction(null, form(filled({ supplierId: '' })));
    expect(result).toMatchObject({ ok: false, code: 'invalid_input', field: 'supplierId', message: RATE_REQUEST_FIELD_TEXT.supplierId });
    expect(result.ok ? null : result.message).not.toBe(PROCUREMENT_ERROR_TEXT.invalid_input);
    expect(result.ok ? null : result.values).toMatchObject({ to: 'desk@synthetic-hotel.example' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('a wrong To names To', async () => {
    const result = await actions.recordRateRequestAction(null, form(filled({ to: 'name@hotel' })));
    expect(result).toMatchObject({ ok: false, field: 'to', message: RATE_REQUEST_FIELD_TEXT.to });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('the database refusing the supplier (archived or another service) names the supplier', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'invalid_input' } });
    const result = await actions.recordRateRequestAction(null, form(filled({ supplierId: OTHER })));
    expect(rpc).toHaveBeenCalledWith('purchase_email_record', expect.objectContaining({ p_supplier_id: OTHER, p_kind: 'rate_request' }));
    expect(result).toMatchObject({ ok: false, code: 'invalid_input', field: 'supplierId', message: RATE_REQUEST_TEXT.supplierRefused });
  });

  it('a database hint names its own field; an unknown hint keeps the general wording', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'invalid_input', hint: 'to' } });
    expect(await actions.recordRateRequestAction(null, form(filled()))).toMatchObject({ ok: false, field: 'to', message: RATE_REQUEST_FIELD_TEXT.to });
    rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'invalid_input', hint: 'supplier' } });
    expect(await actions.recordRateRequestAction(null, form(filled()))).toMatchObject({ ok: false, field: 'supplierId', message: RATE_REQUEST_TEXT.supplierRefused });
    rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'invalid_input', hint: 'kind' } });
    const other = await actions.recordRateRequestAction(null, form(filled()));
    expect(other).toMatchObject({ ok: false, code: 'invalid_input', message: PROCUREMENT_ERROR_TEXT.invalid_input });
    expect(other.ok ? undefined : other.field).toBeUndefined();
  });

  it('rateRequestRefusedField: no hint is the supplier, known hints map, others give null', () => {
    expect(rateRequestRefusedField(null)).toBe('supplierId');
    expect(rateRequestRefusedField('')).toBe('supplierId');
    expect(rateRequestRefusedField('supplier_id')).toBe('supplierId');
    expect(rateRequestRefusedField('body')).toBe('body');
    expect(rateRequestRefusedField('kind')).toBeNull();
    expect(rateRequestRefusedField('toString')).toBeNull();
  });

  it('other refusals keep their own wording', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'not_authorized' } });
    const result = await actions.recordRateRequestAction(null, form(filled()));
    expect(result).toMatchObject({ ok: false, code: 'not_authorized', message: PROCUREMENT_ERROR_TEXT.not_authorized });
    expect(result.ok ? undefined : result.field).toBeUndefined();
  });

  it('a complete form with the switch off is recorded as sent', async () => {
    rpc.mockResolvedValue({ data: { emailId: EMAIL, status: 'marked_sent', outcome: 'created' }, error: null });
    const result = await actions.recordRateRequestAction(null, form(filled()));
    expect(result).toMatchObject({ ok: true, data: { emailId: EMAIL, status: 'marked_sent', outcome: 'created' } });
  });
});

const choice = (supplierId: string, email: string | null = null): SupplierChoice => ({ supplierId, name: 'Synthetic Stays', verificationStatus: 'verified', email, city: null });

describe('Ask for rates drawer: supplier choice and the unusable record button', () => {
  it('starts on the given supplier only when it is in the list, else the first, else none', () => {
    expect(initialSupplierId(OTHER, [choice(SUPPLIER), choice(OTHER)])).toBe(OTHER);
    expect(initialSupplierId(OTHER, [choice(SUPPLIER)])).toBe(SUPPLIER);
    expect(initialSupplierId(null, [choice(SUPPLIER)])).toBe(SUPPLIER);
    expect(initialSupplierId(SUPPLIER, [])).toBe('');
    expect(initialSupplierId(null, [])).toBe('');
  });

  it('a rate request without a supplier is blocked with the reason; with one, or a booking request, it is not', () => {
    expect(recordBlockedReason('rate_request', null)).toBe(RATE_REQUEST_TEXT.recordBlocked);
    expect(recordBlockedReason('rate_request', choice(SUPPLIER, 'desk@synthetic.example'))).toBeNull();
    expect(recordBlockedReason('booking_request', null)).toBeNull();
  });

  it('blocked: the button is unusable, stays focusable and is described by the reason', () => {
    const html = renderToStaticMarkup(createElement(RecordButton, { label: 'Mark as sent', pendingLabel: 'Recording…', blockedReason: RATE_REQUEST_TEXT.recordBlocked }));
    const button = /<button[^>]*>/.exec(html)?.[0] ?? '';
    expect(button).toContain('type="button"');
    expect(button).toContain('aria-disabled="true"');
    expect(button).not.toContain(' disabled=""');
    const describedBy = /aria-describedby="([^"]+)"/.exec(button)?.[1];
    expect(describedBy).toBeTruthy();
    expect(html).toContain(`id="${describedBy}"`);
    expect(html).toContain(RATE_REQUEST_TEXT.recordBlocked);
    expect(html).toContain('Mark as sent');
  });

  it('not blocked: the usual submit button', () => {
    const html = renderToStaticMarkup(createElement(RecordButton, { label: 'Send', pendingLabel: 'Sending…', blockedReason: null }));
    expect(html).toContain('type="submit"');
    expect(html).not.toContain('aria-disabled="');
    expect(html).toContain('Send');
  });

  it('the only supplier refused: no "choose another"; says reload or add a supplier, with the link', () => {
    const html = renderToStaticMarkup(createElement(OnlySupplierRefusedNotice));
    expect(html).toContain(RATE_REQUEST_TEXT.onlySupplierRefused);
    expect(html).toContain('href="/app/purchase/suppliers"');
    expect(html).not.toContain(RATE_REQUEST_TEXT.chooseAnother);
    expect(RATE_REQUEST_TEXT.supplierRefused).not.toContain(RATE_REQUEST_TEXT.chooseAnother);
  });

  it('no supplier: says so and links to the supplier list', () => {
    const html = renderToStaticMarkup(createElement(NoSupplierNotice));
    expect(html).toContain(RATE_REQUEST_TEXT.noSupplier);
    expect(html).toContain('href="/app/purchase/suppliers"');
    expect(html).toContain(`>${RATE_REQUEST_TEXT.addSupplierLink}</a>`);
  });
});
