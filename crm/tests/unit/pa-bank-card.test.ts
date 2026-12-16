import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PA_BANK_TEXT, type PaBankCard } from '@/modules/payment-approval/contracts';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { BankCard, bankAccountText, bankFormProblems, bankStateLine, bankTypedByYou } from '@/views/suppliers/bank-card';

/*
 * Payment approval (contract batch 3, sections 6.5, 8.4 and 10.3): the
 * supplier "Bank details" card. Only Accounts sees the full account number;
 * the person who typed the details never checks them. Synthetic values only.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const act = (async () => ({ ok: true, data: null, message: 'ok' })) as unknown as DecisionAction;

const card = (over: Partial<PaBankCard> = {}): PaBankCard => ({
  open: true,
  state: 'to_check',
  revisionNo: 2,
  accountHolder: 'Example Holder',
  bankName: 'Example Bank',
  ifsc: 'EXMP0001234',
  accountLast4: '4321',
  accountNumber: null,
  addedByName: 'Synthetic Purchase',
  addedAt: '2026-12-14T05:00:00Z',
  checkedByName: null,
  checkedAt: null,
  waitingPayments: null,
  can: { add: true, check: false },
  ...over,
});
const NONE = card({ state: 'none', revisionNo: null, accountHolder: null, bankName: null, ifsc: null, accountLast4: null, addedByName: null, addedAt: null });

const render = (c: PaBankCard) => renderToStaticMarkup(createElement(BankCard, { supplierId: uuid(1), supplierName: 'Example Supplier', card: c, actions: { add: act, check: act } }));

describe('bank card helpers', () => {
  it('state line per state', () => {
    expect(bankStateLine(NONE)).toBe('No bank details yet.');
    expect(bankStateLine(card())).toBe('Typed by Synthetic Purchase on 14 Dec 2026.');
    expect(bankStateLine(card({ state: 'checked', checkedByName: 'Synthetic Accounts', checkedAt: '2026-12-15T05:00:00Z' }))).toBe('Checked by Synthetic Accounts on 15 Dec 2026.');
  });

  it('the full number only when the read sends it (Accounts); otherwise "ending <last 4>"', () => {
    expect(bankAccountText(card())).toBe('ending 4321');
    expect(bankAccountText(card({ accountNumber: '50100012344321' }))).toBe('50100012344321');
    expect(bankAccountText(NONE)).toBeNull();
  });

  it('typed by you: from the read, else inferred for a checker who may not check', () => {
    expect(bankTypedByYou(card({ typedByYou: true }))).toBe(true);
    expect(bankTypedByYou(card({ typedByYou: false, waitingPayments: 1 }))).toBe(false);
    expect(bankTypedByYou(card({ waitingPayments: 1, can: { add: true, check: false } }))).toBe(true);
    // Purchase (no waitingPayments) is never told it typed them unless the read says so.
    expect(bankTypedByYou(card({ waitingPayments: null }))).toBe(false);
    expect(bankTypedByYou(card({ state: 'checked', typedByYou: true }))).toBe(false);
  });

  it('form problems in screen order with the contract wording', () => {
    expect(bankFormProblems({ holder: 'A', bank: 'B', ifsc: 'hdfc0001234', account: '1234 5678', again: '12345678' })).toEqual({});
    expect(bankFormProblems({ holder: ' ', bank: '', ifsc: 'HDFC1234', account: '12345', again: '' })).toEqual({
      holder: PA_BANK_TEXT.holderMissing,
      bank: PA_BANK_TEXT.bankMissing,
      ifsc: 'Enter a valid IFSC (for example HDFC0001234).',
      account: 'Enter the account number: 6 to 18 digits.',
    });
    expect(bankFormProblems({ holder: 'A', bank: 'B', ifsc: 'HDFC0001234', account: '12345678', again: '12345679' })).toEqual({ again: 'The two account numbers do not match.' });
  });
});

describe('BankCard', () => {
  it('closed gate: nothing renders (today’s page)', () => {
    expect(render(card({ open: false }))).toBe('');
  });

  it('none: the line and "Add bank details"', () => {
    const html = render(NONE);
    expect(html).toContain('id="bank-details"');
    expect(html).toContain('>Bank details</h2>');
    expect(html).toContain('No bank details yet.');
    expect(html).toContain('Add bank details');
    expect(html).not.toContain('Account number');
  });

  it('to check, Purchase: badge in words, masked number, "Change bank details", no "Mark as checked"', () => {
    const html = render(card());
    expect(html).toContain('To check by Accounts');
    expect(html).toContain('ending 4321');
    expect(html).toContain('EXMP0001234');
    expect(html).toContain('Change bank details');
    expect(html).not.toContain('Mark as checked');
    expect(html).not.toContain('50100012344321');
  });

  it('to check, Accounts: full number, "Mark as checked" and the waiting payments notice', () => {
    const html = render(card({ accountNumber: '50100012344321', waitingPayments: 2, can: { add: true, check: true }, typedByYou: false }));
    expect(html).toContain('50100012344321');
    expect(html).toContain('Mark as checked');
    expect(html).toContain('2 approved payments wait for this check.');
    expect(PA_BANK_TEXT.waiting(1)).toBe('1 approved payment waits for this check.');
  });

  it('typed by you: no "Mark as checked", the line says another person checks them', () => {
    const html = render(card({ accountNumber: '50100012344321', waitingPayments: 1, can: { add: true, check: false }, typedByYou: true }));
    expect(html).toContain('Typed by you. Another person in Accounts checks them.');
    expect(html).not.toContain('Mark as checked');
  });

  it('checked: badge and line, no waiting notice', () => {
    const html = render(card({ state: 'checked', checkedByName: 'Synthetic Accounts', checkedAt: '2026-12-15T05:00:00Z', waitingPayments: 3 }));
    expect(html).toContain('>Checked<');
    expect(html).toContain('Checked by Synthetic Accounts on 15 Dec 2026.');
    expect(html).not.toContain('wait for this check');
  });
});
