import { CSV_BOM, CSV_EOL, csvCell, paiseToRupees } from '@/modules/accounts-desk/csv';
import { PILOT_EXTRA_REASON_TEXT, type OfficialResult, type PilotExtraReason } from './official-refs';

/**
 * Billing S4 (agent D): the Pilot check CSV (build plan section 3.4; columns
 * of prototype 72-billing.js pilotPage). Pure: no server imports, so a unit
 * test can call it. Same file rules as the Accounts CSV evidence pack: UTF-8
 * with BOM, CRLF line ends, RFC 4180 quoting, formula escaping, amounts as
 * exact rupees with two decimals ("1234.50"; a difference keeps its minus).
 *
 * One line per released bill, then one line per official invoice without a
 * CRM bill (Deal and CRM total empty, "For" holds the reason).
 */

export const PILOT_CSV_COLUMNS = [
  'CRM bill number',
  'Deal',
  'For',
  'CRM total',
  'Official number(s)',
  'Official total',
  'Result',
  'Reason or note',
] as const;

export type PilotCsvRow = {
  number: string | null;
  dealReference: string;
  forText: string | null;
  totalPaise: string;
  result: OfficialResult;
  officialRefs: Array<{ invoiceRef: string }>;
  officialTotalPaise: string | null;
  differencePaise: string | null;
  reason: string | null;
  daysWaiting: number | null;
};

export type PilotCsvExtra = {
  invoiceRef: string;
  invoiceDate: string;
  totalPaise: string;
  reasonCode: PilotExtraReason;
  note: string | null;
};

/** Signed rupees: "-120.00" for a negative difference. */
export function signedRupees(paise: string | null): string | null {
  const unsigned = paiseToRupees(paise);
  if (unsigned === null || paise === null) return null;
  return paise.startsWith('-') && unsigned !== '0.00' ? `-${unsigned}` : unsigned;
}

/** The result in words, as on the screen (never a colour alone). */
export function pilotResultText(row: Pick<PilotCsvRow, 'result' | 'differencePaise' | 'daysWaiting'>): string {
  switch (row.result) {
    case 'matched':
      return 'Matched';
    case 'total_differs': {
      const diff = signedRupees(row.differencePaise);
      return diff ? `Total differs by ${diff.replace(/^-/, '')}` : 'Total differs';
    }
    case 'not_paired':
      return row.daysWaiting === null ? 'Not paired yet' : `Not paired yet, ${row.daysWaiting} ${row.daysWaiting === 1 ? 'day' : 'days'}`;
    case 'grouped_differently':
      return 'Grouped differently';
    case 'no_official':
      return 'No official invoice';
    case 'total_not_typed':
      return 'Official total not typed';
  }
}

function line(values: Array<string | null | undefined>): string {
  return values.map((v) => csvCell(v)).join(',');
}

export function buildPilotCsv(rows: readonly PilotCsvRow[], extras: readonly PilotCsvExtra[]): string {
  const out: string[] = [line([...PILOT_CSV_COLUMNS])];
  for (const r of rows) {
    out.push(line([
      r.number,
      r.dealReference,
      r.forText,
      paiseToRupees(r.totalPaise),
      r.officialRefs.map((o) => o.invoiceRef).join('; ') || null,
      paiseToRupees(r.officialTotalPaise),
      pilotResultText(r),
      r.reason,
    ]));
  }
  for (const x of extras) {
    out.push(line([
      null,
      null,
      PILOT_EXTRA_REASON_TEXT[x.reasonCode],
      null,
      x.invoiceRef,
      paiseToRupees(x.totalPaise),
      'Official invoice without a CRM bill',
      x.note,
    ]));
  }
  return CSV_BOM + out.join(CSV_EOL) + CSV_EOL;
}

/** "pilot-check-<branch>-2026-04.csv", safe characters only. */
export function pilotCsvFileName(branchName: string, month: string): string {
  const branch = branchName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'branch';
  return `pilot-check-${branch}-${month.replace(/[^0-9-]/g, '')}.csv`;
}
