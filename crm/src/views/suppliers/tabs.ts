import { parseTab } from '@/lib/parse-tab';

/*
 * Supplier page tabs (UX redesign R3, DM-21; declutter DC3, 3 Dec 2026).
 * Every address that worked before still opens a page: no ?tab= and
 * ?tab=details open Details, ?tab=contacts|hotels|history open those tabs,
 * and any other value falls back to Details. Declutter DC3 removed the
 * "Bank details" tab (no bank approvals on screen), so the old ?tab=bank now
 * opens Details too, and the header's "Next:" line (supplierNext) is gone.
 * Pure: unit-tested in tests/unit/r3-supplier-tabs.test.ts.
 */

export type SupplierTab = 'details' | 'contacts' | 'hotels' | 'history';

export const SUPPLIER_TABS: readonly SupplierTab[] = ['details', 'contacts', 'hotels', 'history'];

/** The tab a `?tab=` value opens (unknown, missing or the old `bank` → Details). */
export function supplierTabFrom(raw: unknown): SupplierTab {
  return parseTab(raw, SUPPLIER_TABS, 'details');
}

/** The address of one tab of a supplier page (Details has no `?tab=`). */
export function supplierTabHref(basePath: string, supplierId: string, tab: SupplierTab): string {
  return `${basePath}/${supplierId}${tab === 'details' ? '' : `?tab=${tab}`}`;
}
