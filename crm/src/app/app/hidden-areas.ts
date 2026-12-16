/**
 * Hidden areas of the CRM (declutter, release 1; build contract section 2).
 *
 * One list. A hidden area is off the menu, its pages and file links answer
 * "not found" and its server actions refuse. Its code, tables and audit rows
 * stay. The menu (`sections.ts`), notice links (`notices/href.ts`) and the
 * gate (`src/lib/hidden-gate.ts`) all read this list; nothing else decides
 * whether an area is closed.
 *
 * A prefix segment written `[name]` matches any one address segment, so
 * `/app/deals/[id]/documents/[documentId]/pdf` closes the PDF of every Deal.
 * A prefix closes the address itself and everything below it, never a longer
 * sibling (`/app/accounts/cash` does not close `/app/accounts/cashbook`).
 *
 * To reopen an area, remove its entry from `HIDDEN_AREAS`; the key stays in
 * `HiddenAreaKey` so existing gate calls keep compiling.
 */

export type HiddenAreaKey =
  | 'quotations'
  | 'itineraries'
  | 'dues'
  | 'refunds'
  | 'small_balances'
  | 'customer_documents'
  | 'accounts_customers'
  | 'go_ahead'
  | 'supplier_payments'
  | 'supplier_invoices'
  | 'funding'
  | 'department_costs'
  | 'rate_contracts'
  | 'branch_cash'
  | 'company_accounts'
  | 'records'
  | 'tally'
  | 'accounts_settings';

export interface HiddenArea {
  readonly key: HiddenAreaKey;
  /** Address prefixes, each starting with `/app/`. */
  readonly prefixes: readonly string[];
}

export const HIDDEN_AREAS: readonly HiddenArea[] = [
  { key: 'quotations', prefixes: ['/app/quotations'] },
  { key: 'itineraries', prefixes: ['/app/itineraries'] },
  { key: 'dues', prefixes: ['/app/accounts/dues'] },
  { key: 'refunds', prefixes: ['/app/accounts/refunds'] },
  { key: 'small_balances', prefixes: ['/app/accounts/small-balances'] },
  // BL S5 removes the PDF prefix when billing brings customer documents back.
  { key: 'customer_documents', prefixes: ['/app/accounts/documents', '/app/deals/[id]/documents/[documentId]/pdf'] },
  { key: 'accounts_customers', prefixes: ['/app/accounts/customers'] },
  { key: 'go_ahead', prefixes: ['/app/accounts/go-ahead'] },
  // Payment approval (batch 3, contract 7.4): /app/accounts/supplier-payments is no longer statically hidden;
  // its own gate (assertSupplierPaymentsOpen) opens it for Accounts while the area is open.
  { key: 'supplier_payments', prefixes: ['/app/purchase/payments'] },
  { key: 'supplier_invoices', prefixes: ['/app/accounts/supplier-invoices'] },
  { key: 'funding', prefixes: ['/app/accounts/funding'] },
  { key: 'department_costs', prefixes: ['/app/accounts/expenses'] },
  { key: 'rate_contracts', prefixes: ['/app/purchase/rate-contracts'] },
  { key: 'branch_cash', prefixes: ['/app/accounts/cash'] },
  { key: 'company_accounts', prefixes: ['/app/accounts/destinations'] },
  { key: 'records', prefixes: ['/app/accounts/records'] },
  { key: 'tally', prefixes: ['/app/accounts/tally', '/app/admin/accounts/tally-mapping'] },
  // Release 1 only; BL S5 reopens this address as "Bills".
  { key: 'accounts_settings', prefixes: ['/app/admin/accounts'] },
];

const HIDDEN_KEYS: ReadonlySet<HiddenAreaKey> = new Set(HIDDEN_AREAS.map((a) => a.key));

/** True while the area is closed. */
export function isHiddenArea(key: HiddenAreaKey): boolean {
  return HIDDEN_KEYS.has(key);
}

/** The path segments of an address: query, hash, origin and trailing slashes dropped. */
function pathSegments(href: string): string[] | null {
  if (typeof href !== 'string' || href === '') return null;
  let path = href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return null;
    }
  }
  path = path.split(/[?#]/, 1)[0] ?? '';
  if (!path.startsWith('/')) return null;
  let segments: string[];
  try {
    segments = path.split('/').filter((s) => s !== '').map((s) => decodeURIComponent(s));
  } catch {
    segments = path.split('/').filter((s) => s !== '');
  }
  return segments;
}

const PREFIX_SEGMENTS: ReadonlyArray<{ key: HiddenAreaKey; segments: readonly string[] }> = HIDDEN_AREAS.flatMap((a) =>
  a.prefixes.map((p) => ({ key: a.key, segments: p.split('/').filter((s) => s !== '') })),
);

function matches(prefix: readonly string[], segments: readonly string[]): boolean {
  if (segments.length < prefix.length) return false;
  return prefix.every((p, i) => (p.startsWith('[') && p.endsWith(']') ? segments[i] !== '' : segments[i] === p));
}

/** The closed area an address belongs to, or null when the address is open. */
export function hiddenAreaOf(href: string): HiddenAreaKey | null {
  const segments = pathSegments(href);
  if (!segments) return null;
  for (const p of PREFIX_SEGMENTS) {
    if (matches(p.segments, segments)) return p.key;
  }
  return null;
}

/** True when the address (with or without query, hash or origin) falls under a closed area. */
export function isHiddenAddress(href: string): boolean {
  return hiddenAreaOf(href) !== null;
}
