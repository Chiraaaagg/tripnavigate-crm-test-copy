import { describe, expect, it } from 'vitest';
import { CSV_BOM, CSV_EOL } from '@/modules/accounts-desk/csv';
import { PA_ACCOUNT_NUMBER_PATTERN, PA_IFSC_PATTERN, type PaExportRow } from '@/modules/payment-approval/contracts';
import {
  dueDateText,
  PA_CSV_HEADERS,
  paCsvHeaderLine,
  paCsvLine,
  supplierPaymentsCsv,
  supplierPaymentsCsvFileName,
  textCell,
} from '@/modules/payment-approval/csv';

/*
 * Payment approval (contract batch 3, section 7.3; owner answer: a CSV that
 * opens in Excel, no spreadsheet library): "Download for Excel" on Accounts ·
 * Supplier payments. Synthetic values only.
 */

const row = (over: Partial<PaExportRow> = {}): PaExportRow => ({
  refNo: 'SP-2026-900011',
  dealReference: 'SYN-JOD-041',
  supplierName: 'Synthetic Lake Hotels Pvt Ltd',
  accountHolder: 'Synthetic Lake Hotels Pvt Ltd',
  bankName: 'Synthetic Bank',
  accountNumber: '000123456789',
  ifsc: 'SYNB0001234',
  amountPaise: '123450',
  dueDate: '2026-12-18',
  purpose: 'Deposit for Synthetic Lake Palace',
  ...over,
});

/** Split one CSV line into cells, honouring RFC 4180 quotes. */
function cells(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

describe('file format', () => {
  it('UTF-8 BOM, CRLF line ends, the ten headers in contract order', () => {
    const file = supplierPaymentsCsv([row()]);
    expect(file.startsWith(CSV_BOM)).toBe(true);
    const lines = file.slice(CSV_BOM.length).split(CSV_EOL);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('');
    expect(cells(lines[0]!)).toEqual([
      'Request ID',
      'Deal reference',
      'Supplier',
      'Beneficiary name',
      'Bank',
      'Account number',
      'IFSC',
      'Amount (INR)',
      'Due date',
      'Purpose',
    ]);
    expect(PA_CSV_HEADERS).toHaveLength(10);
    expect(paCsvHeaderLine().endsWith('\r\n')).toBe(true);
    expect(file).not.toMatch(/[^\r]\n/);
  });

  it('with no row the file is the header line only', () => {
    expect(supplierPaymentsCsv([])).toBe(CSV_BOM + paCsvHeaderLine());
  });

  it('file name supplier-payments-to-pay-<India date>.csv, never .xlsx', () => {
    // 20:00 UTC on 15 December is 01:30 on 16 December in India.
    expect(supplierPaymentsCsvFileName(new Date('2026-12-15T20:00:00Z'))).toBe('supplier-payments-to-pay-2026-12-16.csv');
    expect(supplierPaymentsCsvFileName()).not.toMatch(/xlsx/);
  });
});

describe('Excel keeps account numbers and IFSC as text', () => {
  it('000123456789 keeps its leading zeros: the cell holds ="000123456789"', () => {
    const line = paCsvLine(row());
    expect(line).toContain('"=""000123456789"""');
    expect(cells(line.replace(/\r\n$/, ''))[5]).toBe('="000123456789"');
  });

  it('an 18-digit number keeps every digit', () => {
    const line = paCsvLine(row({ accountNumber: '123456789012345678' }));
    expect(cells(line.replace(/\r\n$/, ''))[5]).toBe('="123456789012345678"');
  });

  it('IFSC is written in the same text form', () => {
    expect(cells(paCsvLine(row()).replace(/\r\n$/, ''))[6]).toBe('="SYNB0001234"');
  });

  it('a value that does not match its pattern is an ordinary guarded cell, never a formula', () => {
    expect(textCell('=HYPERLINK("x")', PA_ACCOUNT_NUMBER_PATTERN)).toBe(`"'=HYPERLINK(""x"")"`);
    expect(textCell('12 34', PA_ACCOUNT_NUMBER_PATTERN)).toBe('12 34');
    expect(textCell('synb0001234', PA_IFSC_PATTERN)).toBe('synb0001234');
    expect(textCell(null, PA_IFSC_PATTERN)).toBe('');
  });
});

describe('formula guard and quoting', () => {
  it.each(['=cmd', '@SUM(A1)', '+91 Travels', '-Minus Ltd'])('a name starting %j gets a leading apostrophe', (name) => {
    const c = cells(paCsvLine(row({ supplierName: name, accountHolder: name })).replace(/\r\n$/, ''));
    expect(c[2]).toBe(`'${name}`);
    expect(c[3]).toBe(`'${name}`);
  });

  it('commas and quotes are quoted, inner quotes doubled', () => {
    const line = paCsvLine(row({ supplierName: 'Synthetic "Lake", Hotels', purpose: 'Deposit, 2 rooms' }));
    expect(line).toContain('"Synthetic ""Lake"", Hotels"');
    expect(line).toContain('"Deposit, 2 rooms"');
    const c = cells(line.replace(/\r\n$/, ''));
    expect(c).toHaveLength(10);
    expect(c[2]).toBe('Synthetic "Lake", Hotels');
  });
});

describe('amount and due date', () => {
  it('whole paise as rupees with two decimals, no separators: 123450 paise -> 1234.50', () => {
    expect(cells(paCsvLine(row()).replace(/\r\n$/, ''))[7]).toBe('1234.50');
    expect(cells(paCsvLine(row({ amountPaise: '1000000000' })).replace(/\r\n$/, ''))[7]).toBe('10000000.00');
  });

  it('due date as DD-Mon-YYYY, blank when none or not a real date', () => {
    expect(dueDateText('2026-12-18')).toBe('18-Dec-2026');
    expect(dueDateText('2027-01-05')).toBe('05-Jan-2027');
    expect(dueDateText(null)).toBe('');
    expect(dueDateText('2026-02-30')).toBe('');
    expect(cells(paCsvLine(row({ dueDate: null })).replace(/\r\n$/, ''))[8]).toBe('');
  });
});
