import { CSV_BOM, CSV_EOL, csvCell, paiseToRupees } from '@/modules/accounts-desk/csv';
import { PA_ACCOUNT_NUMBER_PATTERN, PA_IFSC_PATTERN, type PaExportRow } from './contracts';

/**
 * The "Download for Excel" file of Accounts · Supplier payments (contract
 * 7.3), pure. A CSV that opens in Excel, not an .xlsx (no spreadsheet library
 * in the project). UTF-8 with BOM, CRLF line ends, RFC 4180 quoting.
 *
 * - Account number and IFSC: a value that matches its pattern is written in
 *   the text-forcing form ="<value>" (the CSV cell holds "=""<value>"""), so
 *   Excel keeps every digit of an 18-digit number and its leading zeros. A
 *   value that does not match goes through csvCell (formula guard, quoting).
 * - Every other column goes through csvCell: a cell starting with =, +, -, @,
 *   tab or carriage return gets a leading apostrophe.
 * - Amount: whole paise as rupees with two decimals ("1234.50"), no separators.
 * - Due date: DD-Mon-YYYY text ("18-Dec-2026"), blank when none.
 * - With no row the file is the header line only.
 */

export const PA_CSV_HEADERS = [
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
] as const;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-12-18" -> "18-Dec-2026"; anything that is not a real date gives "". */
export function dueDateText(iso: string | null | undefined): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '';
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return '';
  return `${iso.slice(8, 10)}-${MONTHS[d.getUTCMonth()]}-${iso.slice(0, 4)}`;
}

/**
 * A value Excel must keep as text: written as ="<value>" (quoted per RFC 4180)
 * when it matches the pattern; otherwise the ordinary guarded cell.
 */
export function textCell(value: string | null | undefined, pattern: RegExp): string {
  if (value == null) return '';
  const v = String(value);
  if (pattern.test(v)) return `"=""${v}"""`;
  return csvCell(v);
}

export function paCsvHeaderLine(): string {
  return PA_CSV_HEADERS.map((h) => csvCell(h)).join(',') + CSV_EOL;
}

export function paCsvLine(row: PaExportRow): string {
  return (
    [
      csvCell(row.refNo),
      csvCell(row.dealReference),
      csvCell(row.supplierName),
      csvCell(row.accountHolder),
      csvCell(row.bankName),
      textCell(row.accountNumber, PA_ACCOUNT_NUMBER_PATTERN),
      textCell(row.ifsc, PA_IFSC_PATTERN),
      csvCell(paiseToRupees(row.amountPaise)),
      csvCell(dueDateText(row.dueDate)),
      csvCell(row.purpose),
    ].join(',') + CSV_EOL
  );
}

/** The whole file as text (BOM, header, one line per row). */
export function supplierPaymentsCsv(rows: readonly PaExportRow[]): string {
  return CSV_BOM + paCsvHeaderLine() + rows.map(paCsvLine).join('');
}

/** India date (YYYY-MM-DD) of an instant, for the file name. */
export function indiaDate(now: Date = new Date()): string {
  return new Date(now.getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
}

/** supplier-payments-to-pay-<YYYY-MM-DD>.csv (India date). */
export function supplierPaymentsCsvFileName(now: Date = new Date()): string {
  return `supplier-payments-to-pay-${indiaDate(now)}.csv`;
}
