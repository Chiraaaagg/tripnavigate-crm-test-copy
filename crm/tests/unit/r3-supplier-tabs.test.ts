import { describe, expect, it } from 'vitest';
import { SUPPLIER_TABS, supplierTabFrom, supplierTabHref } from '@/views/suppliers/tabs';
import { supplierPaymentTaskHref, SUPPLIER_PAYMENTS_TEXT } from '@/views/suppliers/supplier-page';

/**
 * UX redesign R3 (DM-21) and declutter DC3 (3 Dec 2026): every supplier page
 * address that worked before still opens a page. DC3 removed the "Bank
 * details" tab and the header's "Next:" line, so the old ?tab=bank opens
 * Details. The new "Payments made" card links each payment to its task.
 */

describe('supplier page tabs: old addresses keep their tab', () => {
  it('no ?tab= and ?tab=details open Details', () => {
    expect(supplierTabFrom(undefined)).toBe('details');
    expect(supplierTabFrom('details')).toBe('details');
  });
  it('the four tabs that existed before open the same tab', () => {
    for (const t of ['details', 'contacts', 'hotels', 'history'] as const) expect(supplierTabFrom(t)).toBe(t);
  });
  it('declutter DC3: the Bank details tab is gone and ?tab=bank opens Details', () => {
    expect(SUPPLIER_TABS).toEqual(['details', 'contacts', 'hotels', 'history']);
    expect(supplierTabFrom('bank')).toBe('details');
  });
  it('an unknown, misspelt or repeated value falls back the same way as before', () => {
    expect(supplierTabFrom('Bank')).toBe('details');
    expect(supplierTabFrom('payments')).toBe('details');
    expect(supplierTabFrom('')).toBe('details');
    expect(supplierTabFrom(['contacts', 'history'])).toBe('contacts');
  });
  it('tab addresses: Details has no ?tab=, the others carry their value', () => {
    expect(supplierTabHref('/app/purchase/suppliers', 's1', 'details')).toBe('/app/purchase/suppliers/s1');
    expect(supplierTabHref('/app/purchase/suppliers', 's1', 'contacts')).toBe('/app/purchase/suppliers/s1?tab=contacts');
    expect(supplierTabHref('/app/purchase/suppliers', 's1', 'history')).toBe('/app/purchase/suppliers/s1?tab=history');
  });
});

describe('supplier page: Payments made card (declutter DC3)', () => {
  it('each payment links to the task it was recorded on', () => {
    expect(supplierPaymentTaskHref({ department: 'purchase', taskId: 't1' })).toBe('/app/purchase/t1?tab=work');
    expect(supplierPaymentTaskHref({ department: 'flight', taskId: 't2' })).toBe('/app/flight/t2');
    expect(supplierPaymentTaskHref({ department: 'visa', taskId: 't3' })).toBe('/app/visa/t3');
  });
  it('uses the prototype words', () => {
    expect(SUPPLIER_PAYMENTS_TEXT.title).toBe('Payments made');
    expect(SUPPLIER_PAYMENTS_TEXT.subtitle).toBe('Recorded on tasks.');
    expect(SUPPLIER_PAYMENTS_TEXT.empty).toBe('No payments recorded for this supplier yet.');
  });
});
