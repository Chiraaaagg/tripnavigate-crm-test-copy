import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  PA_ACCOUNTS_TEXT,
  PA_BANK_TO_CHECK_ID,
  PA_EXPORT_PATH,
  PA_PAID_TEXT,
  paProofHref,
  paSupplierBankHref,
  type PaPaid,
  type PaPaidRow,
  type PaToPay,
  type PaToPayRow,
} from '@/modules/payment-approval/contracts';
import type { PaClientAction } from '@/views/accounts/record-payments-dialog';
import { SupplierPaymentsPayPage, type SupplierPaymentsPayActions } from '@/views/accounts/supplier-payments-pay';

/*
 * Payment approval (contract batch 3, section 8.3): Accounts · Supplier
 * payments. To pay with checked, to-check and missing bank details, the
 * toolbar (Download for Excel, Record payments), the warning above the
 * table, the empty states and the Paid tab. Synthetic values only.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const act = (async () => ({ ok: true, data: null, message: 'ok' })) as unknown as PaClientAction;
const actions: SupplierPaymentsPayActions = { record: act, recordBulk: act, upload: act, void: act };

const row = (n: number, over: Partial<PaToPayRow> = {}): PaToPayRow => ({
  id: uuid(100 + n),
  refNo: `SP-2026-90001${n}`,
  rowVersion: 2,
  dealId: uuid(200 + n),
  dealReference: `SYN-JOD-04${n}`,
  branchName: 'Jodhpur',
  taskId: uuid(300 + n),
  serviceTitle: 'Synthetic Lake Palace',
  serviceType: 'hotel',
  supplierId: uuid(400 + n),
  supplierName: `Synthetic Supplier ${n}`,
  part: 'deposit',
  amountPaise: '4500000',
  dueDate: '2026-12-20',
  note: 'Hold the rooms.',
  purpose: 'Deposit for Synthetic Lake Palace',
  requestedByName: 'Synthetic Purchase',
  approvedByName: 'Synthetic Manager',
  approvedAt: '2026-12-15T05:30:00Z',
  billEvidenceId: null,
  bankState: 'checked',
  bank: { accountHolder: `Synthetic Holder ${n}`, bankName: 'Synthetic Bank', accountNumber: '000123456789', ifsc: 'SYNB0001234' },
  blockedReason: null,
  canPay: true,
  ...over,
});

const mixed: PaToPay = {
  rows: [row(1), row(2, { bankState: 'to_check', bank: null, canPay: false }), row(3, { bankState: 'none', bank: null, canPay: false })],
  counts: { toPay: 3, bankToCheck: 1 },
};

const render = (p: { tab?: 'to_pay' | 'paid'; toPay?: PaToPay; paid?: PaPaid | null; count?: number | null } = {}) =>
  renderToStaticMarkup(
    createElement(SupplierPaymentsPayPage, {
      tab: p.tab ?? 'to_pay',
      toPay: p.toPay ?? mixed,
      paid: p.paid ?? null,
      toPayCount: p.count === undefined ? (p.toPay ?? mixed).counts.toPay : p.count,
      today: '2026-12-16',
      actions,
    }),
  );

describe('Accounts · Supplier payments: header, tabs and search', () => {
  it('the contract header, To pay (N) and Paid tabs, and the search box', () => {
    const html = render();
    expect(html).toContain(`>${PA_ACCOUNTS_TEXT.title}</h1>`);
    expect(html).toContain(PA_ACCOUNTS_TEXT.description);
    expect(html).toContain('To pay (3)');
    expect(html).toContain('href="/app/accounts/supplier-payments?tab=paid"');
    expect(html).toMatch(/aria-current="page"[^>]*>[^<]*To pay/);
    expect(html).toContain(`placeholder="${PA_ACCOUNTS_TEXT.searchPlaceholder}"`);
    expect(html).toContain(`>${PA_ACCOUNTS_TEXT.search}</label>`);
  });

  it('with no count the tab says To pay without a number', () => {
    const html = render({ count: null });
    expect(html).not.toContain('To pay (');
  });
});

describe('To pay', () => {
  it('toolbar: Download for Excel links to the CSV route with its hint; never says xlsx', () => {
    const html = render();
    expect(html).toContain(`href="${PA_EXPORT_PATH}"`);
    expect(html).toContain(PA_ACCOUNTS_TEXT.download);
    expect(html).toContain(PA_ACCOUNTS_TEXT.downloadHint);
    expect(html.toLowerCase()).not.toContain('xlsx');
    expect(html).toContain(`>${PA_ACCOUNTS_TEXT.recordSelected}</button>`);
  });

  it('nothing ticked: Record payments is aria-disabled, never disabled', () => {
    const html = render();
    const button = html.match(/<button[^>]*>Record payments<\/button>/)?.[0] ?? '';
    expect(button).toContain('aria-disabled="true"');
    expect(button).not.toMatch(/\sdisabled=""/);
  });

  it('the columns in contract order', () => {
    const html = render();
    let at = -1;
    for (const c of ['Request', 'Deal', 'Supplier', 'For', 'Amount', 'Pay by', 'Bank details']) {
      const i = html.indexOf(`>${c}</th>`);
      expect(i, c).toBeGreaterThan(at);
      at = i;
    }
  });

  it('a request that cannot be paid now says why, shows no bank values and cannot be ticked or recorded', () => {
    const blocked: PaToPay = { rows: [row(7, { bank: null, blockedReason: 'trip_cancelled', canPay: false })], counts: { toPay: 1, bankToCheck: 0 } };
    const html = render({ toPay: blocked });
    expect(html).toContain('Do not pay');
    expect(html).toContain('The trip was cancelled after approval. The Manager can return this request.');
    expect(html).not.toContain('A/c 000123456789');
    const tick = html.match(/<input[^>]*aria-label="Select SP-2026-900017"[^>]*>/)?.[0] ?? '';
    expect(tick).toMatch(/\saria-disabled="true"/);
  });

  it('checked bank details show holder, bank, A/c and IFSC; the row can be ticked and recorded', () => {
    const html = render();
    expect(html).toContain('Synthetic Holder 1');
    expect(html).toContain('A/c 000123456789');
    expect(html).toContain('IFSC SYNB0001234');
    const tick = html.match(/<input[^>]*aria-label="Select SP-2026-900011"[^>]*>/)?.[0] ?? '';
    expect(tick).toContain('type="checkbox"');
    // The class list carries Tailwind aria-disabled: variants; the attribute itself must be absent.
    expect(tick).not.toMatch(/\saria-disabled=/);
    expect(html).toContain('₹45,000');
  });

  it('bank details to check: badge, link to the supplier page, tick box aria-disabled and described', () => {
    const html = render();
    expect(html).toContain(PA_ACCOUNTS_TEXT.bankToCheck);
    expect(html).toContain(`href="${paSupplierBankHref(uuid(402)).replace(/&/g, '&amp;')}"`);
    expect(html).toContain(PA_ACCOUNTS_TEXT.checkBank);
    const tick = html.match(/<input[^>]*aria-label="Select SP-2026-900012"[^>]*>/)?.[0] ?? '';
    expect(tick).toContain('aria-disabled="true"');
    const describedBy = tick.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(describedBy).toBeTruthy();
    expect(html).toContain(`id="${describedBy}"`);
  });

  it('no bank details: badge and the Purchase line; not payable', () => {
    const html = render();
    expect(html).toContain(PA_ACCOUNTS_TEXT.noBank);
    expect(html).toContain(PA_ACCOUNTS_TEXT.noBankLine);
    const tick = html.match(/<input[^>]*aria-label="Select SP-2026-900013"[^>]*>/)?.[0] ?? '';
    expect(tick).toContain('aria-disabled="true"');
  });

  it('the warning above the table names the count, anchored bank-to-check', () => {
    const html = render();
    expect(html).toContain(`id="${PA_BANK_TO_CHECK_ID}"`);
    expect(html).toContain(PA_ACCOUNTS_TEXT.bankNotice(1));
    expect(html.indexOf(`id="${PA_BANK_TO_CHECK_ID}"`)).toBeLessThan(html.indexOf('<table'));
    expect(render({ toPay: { rows: [row(1)], counts: { toPay: 1, bankToCheck: 0 } } })).not.toContain(`id="${PA_BANK_TO_CHECK_ID}"`);
  });

  it('Show details: note, asked by and approved by', () => {
    const html = render();
    expect(html).toContain(PA_ACCOUNTS_TEXT.showDetails);
    expect(html).toContain('Hold the rooms.');
    expect(html).toContain('Synthetic Purchase');
    expect(html).toContain('Synthetic Manager');
  });

  it('empty: Nothing to pay and the contract line; no table', () => {
    const html = render({ toPay: { rows: [], counts: { toPay: 0, bankToCheck: 0 } } });
    expect(html).toContain(PA_ACCOUNTS_TEXT.emptyTitle);
    expect(html).toContain(PA_ACCOUNTS_TEXT.emptyText);
    expect(html).not.toContain('<table');
  });

  it('no selling price, margin or customer amount is ever shown', () => {
    const html = render();
    expect(html).not.toMatch(/selling|margin|customer paid/i);
  });
});

describe('Paid', () => {
  const paidRow = (n: number, over: Partial<PaPaidRow> = {}): PaPaidRow => {
    const base: Partial<PaToPayRow> = { ...row(n) };
    delete base.bank;
    delete base.canPay;
    return {
      ...(base as Omit<PaToPayRow, 'bank' | 'canPay'>),
      paymentMadeId: uuid(500 + n),
      paymentMadeRowVersion: 1,
      paidOn: '2026-12-14',
      paymentMode: 'bank_transfer',
      reference: 'SYNUTR000911',
      proofEvidenceId: uuid(600 + n),
      recordedByName: 'Synthetic Accounts',
      recordedAt: '2026-12-14T09:00:00Z',
      canVoid: true,
      ...over,
    };
  };

  it('columns in contract order, proof link or None, Cancel this entry, the 90-day line', () => {
    const html = render({ tab: 'paid', paid: { rows: [paidRow(1), paidRow(2, { proofEvidenceId: null, canVoid: false })] } });
    let at = -1;
    for (const c of ['Request', 'Deal', 'Supplier', 'For', 'Amount', 'Paid on', 'Paid by', 'Reference', 'Recorded by', 'Proof']) {
      const i = html.indexOf(`>${c}</th>`);
      expect(i, c).toBeGreaterThan(at);
      at = i;
    }
    expect(html).toContain(`href="${paProofHref(uuid(601))}"`);
    expect(html).toContain(PA_PAID_TEXT.none);
    expect(html).toContain('SYNUTR000911');
    expect(html).toContain('Bank transfer');
    expect(html).toContain(PA_PAID_TEXT.subLine);
    expect(html).toContain(PA_PAID_TEXT.voidTrigger);
    const onlyLocked = render({ tab: 'paid', paid: { rows: [paidRow(2, { canVoid: false })] } });
    expect(onlyLocked).not.toContain(PA_PAID_TEXT.voidTrigger);
    expect(html).not.toContain(PA_ACCOUNTS_TEXT.download);
  });

  it('empty: No payment recorded in the last 90 days', () => {
    const html = render({ tab: 'paid', paid: { rows: [] } });
    expect(html).toContain(PA_PAID_TEXT.empty);
    expect(html).not.toContain('<table');
  });
});
