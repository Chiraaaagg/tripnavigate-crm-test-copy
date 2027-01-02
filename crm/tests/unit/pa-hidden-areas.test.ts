import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HIDDEN_AREAS, hiddenAreaOf, isHiddenAddress } from '@/app/app/hidden-areas';
import { type NoticeItemDTO } from '@/modules/notices/contracts';
import { noticeHref } from '@/modules/notices/href';
import { PA_ACCOUNTS_PATH, PA_EXPORT_PATH, paBillHref, paProofHref, paSupplierBankHref, paTaskHref } from '@/modules/payment-approval/contracts';

/*
 * Payment approval (issues batch 3, contract 7.4, lead): the supplier_payments
 * hidden area keeps its key but closes only /app/purchase/payments. The
 * Accounts page is no longer statically hidden; its layout, page, file route
 * and export answer "not found" unless the person may use Accounts and
 * supplier_payment_counts().open (switch On, or a request still waiting).
 */

const crm = join(import.meta.dirname, '..', '..');
const read = (path: string) => readFileSync(join(crm, path), 'utf8');
const ID = '0b7d5a2e-1c4f-4a8b-9e3d-5f6a7b8c9d0e';

const item = (over: Partial<NoticeItemDTO>): NoticeItemDTO =>
  ({ noticeId: ID, seq: 1, kind: 'payment_to_record', priority: 'normal', params: {}, dealId: null, dealReference: null, department: null, taskId: null, link: null, createdAt: '2026-12-16T10:00:00.000Z', readAt: null, ...over }) as NoticeItemDTO;

describe('the supplier_payments hidden area', () => {
  it('keeps its key and closes only the old Purchase payments pages', () => {
    const area = HIDDEN_AREAS.find((a) => a.key === 'supplier_payments')!;
    expect(area.prefixes).toEqual(['/app/purchase/payments']);
    expect(isHiddenAddress('/app/purchase/payments')).toBe(true);
    expect(hiddenAreaOf(`/app/purchase/payments/${ID}`)).toBe('supplier_payments');
  });

  it('the Accounts page, its export and every new link are not statically hidden', () => {
    for (const href of [PA_ACCOUNTS_PATH, `${PA_ACCOUNTS_PATH}?tab=paid`, PA_EXPORT_PATH, `${PA_ACCOUNTS_PATH}/files/${ID}`, paBillHref(ID), paProofHref(ID), paSupplierBankHref(ID), paTaskHref(ID)]) {
      expect(isHiddenAddress(href), href).toBe(false);
    }
  });

  it('notices: payment_to_record opens the Accounts page; bank details open the supplier', () => {
    expect(noticeHref(item({ link: { kind: 'supplier_payment', id: ID } } as Partial<NoticeItemDTO>))).toBe(PA_ACCOUNTS_PATH);
    expect(noticeHref(item({ kind: 'bank_details_to_approve', link: { kind: 'supplier', id: ID } } as Partial<NoticeItemDTO>))).toBe(paSupplierBankHref(ID));
  });
});

describe('the address gate on the Accounts page', () => {
  it('layout and page call assertSupplierPaymentsOpen; the file route and the export use supplierPaymentsOpenFor', () => {
    expect(read('src/app/app/accounts/supplier-payments/layout.tsx')).toMatch(/await assertSupplierPaymentsOpen\(staff\)/);
    expect(read('src/app/app/accounts/supplier-payments/page.tsx')).toMatch(/await assertSupplierPaymentsOpen\(staff\)/);
    expect(read('src/app/app/accounts/supplier-payments/files/[id]/route.ts')).toMatch(/supplierPaymentsOpenFor\(staff\)/);
    expect(read('src/modules/payment-approval/server/export.ts')).toMatch(/supplierPaymentsOpenFor\(staff\)/);
    for (const f of ['layout.tsx', 'page.tsx', 'files/[id]/route.ts', 'export/route.ts']) {
      expect(read(`src/app/app/accounts/supplier-payments/${f}`), f).not.toMatch(/assertAreaOpen\('supplier_payments'\)/);
    }
  });

  it('the gate needs Accounts and counts.open', () => {
    const gate = read('src/modules/payment-approval/server/gate.ts');
    expect(gate).toMatch(/if \(!canUseAccounts\(staff\.access, financeEntities\)\) return false;/);
    expect(gate).toMatch(/return counts\?\.open === true;/);
  });

  it('the supplier bill route opens for every reader the database allows, only while approval is open', () => {
    const route = read('src/app/app/purchase/files/supplier-money/[id]/route.ts');
    expect(route).toMatch(/\(await loadSupplierPaymentCounts\(staff\)\)\?\.open === true/);
    expect(route).toMatch(/return supplierMoneyEvidenceDownloadResponse\(id\);/);
    expect(route).not.toMatch(/canUseAccounts/);
  });
});
