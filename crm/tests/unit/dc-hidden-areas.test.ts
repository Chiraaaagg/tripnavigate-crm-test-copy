import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { HIDDEN_AREAS, hiddenAreaOf, isHiddenAddress, isHiddenArea, type HiddenAreaKey } from '@/app/app/hidden-areas';
import { HIDDEN_AREA_MESSAGE, assertAreaOpen, refuseIfHidden } from '@/lib/hidden-gate';
import { NOTICE_KINDS, NOTICE_LINK_KINDS, NOTICE_TONE, type NoticeItemDTO, type NoticeLinkKind, noticeText } from '@/modules/notices/contracts';
import { noticeHref } from '@/modules/notices/href';
import { CLOSED_FILES, CLOSED_PAGES } from '../e2e/dc-hidden-support';

/**
 * Declutter DC0 (build contract section 2): the hidden-areas list, the gate in
 * every page, layout and route handler of a hidden folder, the refusal in
 * every server action of a closed area, and notice links to closed addresses.
 * Static checks read the source files; nothing here needs a database.
 */

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));

const crm = join(import.meta.dirname, '..', '..');
const appDir = join(crm, 'src', 'app');

const ALL_KEYS: HiddenAreaKey[] = [
  'quotations', 'itineraries', 'dues', 'refunds', 'small_balances', 'accounts_customers', 'go_ahead',
  'supplier_payments', 'supplier_invoices', 'funding', 'department_costs', 'rate_contracts', 'branch_cash', 'company_accounts',
  'records', 'tally',
];
// Issues batch 6 (contract section 9): customer_documents (Accounts › Bills) and accounts_settings reopened.
const REOPENED_KEYS: HiddenAreaKey[] = ['customer_documents', 'accounts_settings'];

describe('hidden-areas list (contract section 2)', () => {
  it('lists the sixteen closed areas (eighteen of release 1, less the two batch 6 reopened), each once, with /app/ prefixes', () => {
    expect(HIDDEN_AREAS.map((a) => a.key).sort()).toEqual([...ALL_KEYS].sort());
    for (const area of HIDDEN_AREAS) {
      expect(area.prefixes.length, area.key).toBeGreaterThan(0);
      for (const prefix of area.prefixes) expect(prefix, area.key).toMatch(/^\/app\/[a-z]/);
    }
    for (const key of ALL_KEYS) expect(isHiddenArea(key), key).toBe(true);
    for (const key of REOPENED_KEYS) expect(isHiddenArea(key), key).toBe(false);
  });

  it.each([
    ['/app/quotations', 'quotations'],
    ['/app/quotations/new', 'quotations'],
    ['/app/quotations/drafts/abc', 'quotations'],
    ['/app/itineraries/abc/preview', 'itineraries'],
    ['/app/accounts/dues', 'dues'],
    ['/app/accounts/dues?preset=overdue', 'dues'],
    ['/app/accounts/refunds#payout', 'refunds'],
    ['/app/accounts/small-balances/monthly', 'small_balances'],
    ['/app/accounts/customers/c1', 'accounts_customers'],
    ['/app/accounts/go-ahead', 'go_ahead'],
    ['/app/purchase/payments', 'supplier_payments'],
    ['/app/accounts/supplier-invoices', 'supplier_invoices'],
    ['/app/accounts/funding', 'funding'],
    ['/app/accounts/expenses', 'department_costs'],
    ['/app/purchase/rate-contracts/r1/import', 'rate_contracts'],
    ['/app/accounts/cash', 'branch_cash'],
    ['/app/accounts/cash/', 'branch_cash'],
    ['/app/accounts/%63ash', 'branch_cash'],
    ['https://crm.example.test/app/accounts/cash?x=1', 'branch_cash'],
    ['/app/accounts/destinations', 'company_accounts'],
    ['/app/accounts/records?q=BX-1001', 'records'],
    ['/app/accounts/tally/exports/e1/left-out', 'tally'],
    ['/app/admin/accounts/tally-mapping', 'tally'],
  ] as const)('%s is closed (%s)', (href, key) => {
    expect(hiddenAreaOf(href)).toBe(key);
    expect(isHiddenAddress(href)).toBe(true);
  });

  it.each([
    '/app',
    '/app/accounts',
    '/app/accounts/claims',
    '/app/accounts/deals/d1',
    '/app/accounts/cashbook',
    '/app/accounts/records-old',
    // Payment approval (batch 3): its own gate decides (assertSupplierPaymentsOpen), not the hidden list.
    '/app/accounts/supplier-payments',
    '/app/accounts/supplier-payments?tab=paid',
    '/app/approvals?tab=refunds',
    '/app/deals/d1',
    '/app/deals/d1/documents/x9',
    '/app/deals/d1?tab=money#refunds',
    '/app/purchase',
    '/app/purchase/t1',
    '/app/purchase/suppliers',
    '/app/flight/t1',
    '/app/visa/t1',
    '/app/admin',
    '/app/admin/customer-messages?tab=setup',
    // Issues batch 6: reopened (Accounts › Bills, the bill PDF, Settings › Accounts).
    '/app/accounts/documents?dealReference=BX-1001',
    '/app/accounts/documents/pilot',
    '/app/deals/d1/documents/x9/pdf',
    '/app/admin/accounts',
    '/print/itinerary/j1',
    '/print/customer-document/j1',
    '',
    'app/accounts/cash',
    '#top',
  ])('%s stays open', (href) => {
    expect(hiddenAreaOf(href)).toBeNull();
    expect(isHiddenAddress(href)).toBe(false);
  });
});

describe('hidden-gate', () => {
  it('assertAreaOpen answers "not found" for every closed area', () => {
    for (const key of ALL_KEYS) expect(() => assertAreaOpen(key), key).toThrow('NEXT_NOT_FOUND');
  });

  it('refuseIfHidden returns the standard refusal (not_authorized, plain message)', () => {
    for (const key of ALL_KEYS) {
      expect(refuseIfHidden(key), key).toEqual({ ok: false, code: 'not_authorized', message: HIDDEN_AREA_MESSAGE });
    }
    expect(HIDDEN_AREA_MESSAGE).toBe('This part of the CRM is not available.');
  });
});

/** Every file under a folder, as paths relative to it with forward slashes. */
function filesUnder(dir: string, root: string = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path, root));
    else out.push(relative(root, path).split(sep).join('/'));
  }
  return out;
}

/** The address of a route file under src/app: route groups `(x)` dropped, `[x]` kept (it matches any segment). */
function routeAddress(file: string): string {
  const folders = file.split('/').slice(0, -1).filter((s) => !(s.startsWith('(') && s.endsWith(')')));
  return `/${folders.join('/')}`;
}

const ROUTE_FILES = filesUnder(appDir).filter((f) => /(^|\/)(page|layout)\.tsx$|(^|\/)route\.ts$/.test(f));
const GATED_ROUTE_FILES = ROUTE_FILES.map((file) => ({ file, key: hiddenAreaOf(routeAddress(file)) })).filter(
  (r): r is { file: string; key: HiddenAreaKey } => r.key !== null,
);

describe('every page, layout and route handler of a closed area calls the gate first', () => {
  it('finds the closed route files (pages, layouts and handlers of all sixteen closed areas)', () => {
    expect(GATED_ROUTE_FILES.length).toBeGreaterThanOrEqual(50); // 55 after batch 6 reopened two areas
    expect(new Set(GATED_ROUTE_FILES.map((r) => r.key))).toEqual(new Set(ALL_KEYS));
  });

  it.each(GATED_ROUTE_FILES.map((r) => [r.file, r.key] as const))('%s calls assertAreaOpen(%s) before any await', (file, key) => {
    const text = readFileSync(join(appDir, file), 'utf8');
    expect(text).toContain("import { assertAreaOpen } from '@/lib/hidden-gate';");
    const call = text.indexOf(`assertAreaOpen('${key}');`);
    expect(call, `${file}: assertAreaOpen('${key}') missing`).toBeGreaterThan(-1);
    const firstAwait = text.indexOf('await ');
    if (firstAwait > -1) expect(call, `${file}: an await runs before the gate`).toBeLessThan(firstAwait);
    expect(text.indexOf('assertAreaOpen('), `${file}: first gate call names another area`).toBe(call);
  });

  // Contract 2.1 (review 2, G3): the print view of a customer document sits outside the closed prefixes (its address is
  // not hidden by the list) but is closed in release 1 by its own gate, like its PDF.
  it('the Deal document print view calls assertAreaOpen(customer_documents) before any await', () => {
    const file = 'app/deals/[id]/documents/[documentId]/page.tsx';
    const text = readFileSync(join(appDir, file), 'utf8');
    expect(text).toContain("import { assertAreaOpen } from '@/lib/hidden-gate';");
    const call = text.indexOf("assertAreaOpen('customer_documents');");
    expect(call, `${file}: gate missing`).toBeGreaterThan(-1);
    expect(call, `${file}: an await runs before the gate`).toBeLessThan(text.indexOf('await '));
  });

  it('the browser walk (tests/e2e/dc-hidden-support.ts) visits every closed page and route handler', () => {
    const fits = (pattern: string, address: string) => {
      const a = pattern.split('/');
      const b = address.split('/');
      return a.length === b.length && a.every((s, i) => (s.startsWith('[') && s.endsWith(']') ? b[i] !== '' : s === b[i]));
    };
    for (const { file } of GATED_ROUTE_FILES.filter((r) => !r.file.endsWith('/layout.tsx'))) {
      const walked: readonly string[] = file.endsWith('/route.ts') ? CLOSED_FILES : CLOSED_PAGES;
      expect(walked.some((address) => fits(routeAddress(file), address)), `${file} is not walked`).toBe(true);
    }
    for (const address of [...CLOSED_PAGES, ...CLOSED_FILES]) expect(isHiddenAddress(address), address).toBe(true);
  });

  it.each(HIDDEN_AREAS.flatMap((a) => a.prefixes.filter((p) => !p.includes('[')).map((p) => [p, a.key] as const)))(
    'the folder of %s has a gate layout (%s)',
    (prefix, key) => {
      const layout = GATED_ROUTE_FILES.find((r) => r.file.endsWith('/layout.tsx') && routeAddress(r.file) === prefix);
      expect(layout, `${prefix}: no layout.tsx`).toBeDefined();
      expect(layout?.key).toBe(key);
    },
  );
});

/**
 * Action files of closed areas (contract section 2, "action files"). `open`
 * lists the actions kept open on purpose: the Settings switches of closed
 * areas, which stay on the Settings screens.
 */
const ACTION_FILES: Array<{ file: string; keys: HiddenAreaKey[]; open: string[]; count: number }> = [
  { file: 'src/modules/quotations/server/actions.ts', keys: ['quotations'], open: [], count: 17 },
  { file: 'src/modules/quotations/server/money-actions.ts', keys: ['quotations'], open: [], count: 4 },
  { file: 'src/modules/quotations/server/referral-actions.ts', keys: ['quotations'], open: [], count: 8 },
  { file: 'src/modules/itineraries/server/actions.ts', keys: ['itineraries'], open: [], count: 9 },
  { file: 'src/modules/refunds/server/actions.ts', keys: ['refunds'], open: ['setRefundsEnabledAction'], count: 9 },
  { file: 'src/modules/write-offs/server/actions.ts', keys: ['small_balances'], open: ['setWriteOffAction'], count: 5 },
  { file: 'src/modules/rate-contracts/server/actions.ts', keys: ['rate_contracts'], open: ['setRateContractsEnabledAction'], count: 10 },
  { file: 'src/modules/rate-contracts/server/rate-sheet-actions.ts', keys: ['rate_contracts'], open: [], count: 2 },
  { file: 'src/modules/accounts-desk/server/actions.ts', keys: ['tally', 'records'], open: ['setTallyExportEnabledAction'], count: 13 },
  { file: 'src/modules/accounts-desk/server/tally-file-actions.ts', keys: ['tally'], open: [], count: 7 },
  { file: 'src/modules/parties/server/party-check-actions.ts', keys: ['accounts_customers'], open: [], count: 3 },
  {
    file: 'src/modules/finance/server/actions.ts',
    keys: ['branch_cash', 'company_accounts'],
    open: [
      'saveBillingAction',
      'verifyBillingAction',
      'returnReviewAction',
      'approveReviewAction',
      'recordReceiptAction',
      'recordCheckedReceiptAction',
      'verifyReceiptAction',
      'rejectReceiptAction',
      'clearChequeAction',
      'markChequeAction',
      'representChequeAction',
      'reverseReceiptAction',
      'uploadEvidenceAction',
      'updatePolicyAction',
    ],
    count: 24,
  },
  { file: 'src/modules/finance/server/expense-actions.ts', keys: ['department_costs'], open: [], count: 2 },
  // Review 2: the hotel go-ahead decision is the one closed action of the Purchase file (contract 2.1, go_ahead); the
  // rest of Purchase stays open.
  {
    file: 'src/modules/procurement/server/actions.ts',
    keys: ['go_ahead'],
    open: [
      'createSupplierAction',
      'updateSupplierAction',
      'addBeneficiaryAction',
      'addQuoteAction',
      'withdrawQuoteAction',
      'proposeCostAction',
      'uploadPurchaseEvidenceAction',
      'removePurchaseEvidenceAction',
      'confirmSupplierAction',
      'verifySupplierAction',
      'approveBeneficiaryAction',
      'approveOverBudgetAction',
      'releaseTaskAction',
      'reassignTaskAction',
      'moveFinishedTaskAction',
      'recordRateRequestAction',
      'sendBookingRequestAction',
      'openTripCancellationAction',
      'setCancellationChargeAction',
      'sendCancellationChargesAction',
      'decideCancellationAction',
      'setSupplierEmailSendingAction',
    ],
    count: 23,
  },
  {
    file: 'src/modules/supplier-money/server/actions.ts',
    keys: ['supplier_payments', 'funding', 'supplier_invoices'],
    open: ['uploadSupplierMoneyFileAction', 'uploadSupplierDocumentAction'],
    count: 11,
  },
];

/**
 * Each exported async function of a file, with the area it refuses when its
 * body opens with the session gate and then, at once, the refusal. The session
 * gate stays first (tests/unit/br-actions-gate-first.test.ts: a signed-out call
 * does nothing before it); the refusal comes before any other statement.
 */
function actionsOf(text: string): Array<{ name: string; key: string | null }> {
  const starts = [...text.matchAll(/^export async function (\w+)/gm)];
  return starts.map((m, i) => {
    const segment = text.slice(m.index, starts[i + 1]?.index ?? text.length);
    // Comment lines may sit between the session gate and the refusal (no statement may).
    const gate = /\{\n\s*(?:const \w+ = )?await requireStaff\(\);\n(?:[ \t]*\/\/[^\n]*\n)*\s*const hidden = refuseIfHidden\('([a-z_]+)'\);\n\s*if \(hidden\) return [^;\n]*\bhidden\b[^;\n]*;/.exec(segment);
    const before = gate ? segment.slice(0, gate.index) : '';
    return { name: m[1] ?? '', key: gate && !before.includes('await ') ? (gate[1] ?? null) : null };
  });
}

describe('every server action of a closed area refuses right after the session gate, before reading or writing anything', () => {
  it.each(ACTION_FILES.map((a) => [a.file, a] as const))('%s', (file, spec) => {
    const text = readFileSync(join(crm, file), 'utf8');
    expect(text).toMatch(/import \{[^}]*\brefuseIfHidden\b[^}]*\} from '@\/lib\/hidden-gate';/);
    const actions = actionsOf(text);
    expect(actions.length, `${file}: number of exported actions changed; review the gate`).toBe(spec.count);
    for (const action of actions) {
      if (spec.open.includes(action.name)) {
        expect(action.key, `${action.name} is kept open on purpose`).toBeNull();
        continue;
      }
      expect(action.key, `${file}: ${action.name} does not open with requireStaff() then refuseIfHidden`).not.toBeNull();
      expect(spec.keys, `${file}: ${action.name} names area ${action.key}`).toContain(action.key);
    }
  });
});

describe('notices (contract: notice kinds)', () => {
  const base = { department: null, dealReference: 'BX-1001', dealId: 'd0000000-0000-4000-8000-000000000001' } as const;
  const href = (kind: NoticeItemDTO['kind'], link: NoticeLinkKind, over: Partial<NoticeItemDTO> = {}) =>
    noticeHref({ ...base, kind, link: { kind: link, id: 'e0000000-0000-4000-8000-000000000001' }, ...over });

  it('links to closed addresses resolve to no link; open ones are unchanged', () => {
    expect(href('refund_payout_due', 'refund')).toBeNull();
    expect(href('supplier_refund_due', 'supplier_refund')).toBeNull();
    // Issues batch 6 (contract section 9): Customer documents is open again as Accounts › Bills.
    expect(href('document_to_release', 'customer_document')).toBe('/app/accounts/documents?dealReference=BX-1001');
    // Issues batch 3: Accounts > Supplier payments is a live page again (its page 404s while closed).
    expect(href('payment_to_approve', 'supplier_payment')).toBe('/app/accounts/supplier-payments');
    expect(href('funding_to_approve', 'funding')).toBeNull();
    expect(href('go_ahead_to_approve', 'go_ahead')).toBeNull();
    expect(href('tally_exception', 'workspace_row')).toBeNull();
    expect(href('write_off_to_approve', 'small_balances')).toBeNull();
    expect(href('contract_to_approve', 'rate_contract')).toBeNull();

    expect(href('refund_to_approve', 'refund')).toBe('/app/approvals?tab=refunds');
    // Review 2 H6: the Deal page has no refund card while Refunds is hidden, so the notice has no link.
    expect(href('refund_paid', 'refund')).toBeNull();
    expect(href('receipt_to_verify', 'claim')).toBe('/app/accounts/claims');
    expect(href('review_returned', 'deal')).toBe('/app/deals/e0000000-0000-4000-8000-000000000001');
    expect(href('package_approved', 'task', { department: 'purchase' })).toBe('/app/purchase/e0000000-0000-4000-8000-000000000001');
    expect(href('timer_stalled', 'timer')).toBe('/app/admin/customer-messages?tab=setup');
  });

  it('no notice link of any kind opens a closed address', () => {
    for (const kind of NOTICE_KINDS) {
      for (const link of NOTICE_LINK_KINDS) {
        for (const department of [null, 'purchase', 'flight', 'visa'] as const) {
          const h = href(kind, link, { department });
          if (h !== null) expect(isHiddenAddress(h), `${kind}/${link} ${h}`).toBe(false);
        }
      }
    }
  });

  it('package_approved: "Package approved. You may book all N hotels." (no amount), silent', () => {
    expect(NOTICE_KINDS).toContain('package_approved');
    const text = (status: string | undefined) =>
      noticeText({ kind: 'package_approved', params: { dealReference: 'BX-1001', department: 'purchase', serviceType: 'hotel', versionNo: 2, status }, dealReference: 'BX-1001', department: 'purchase' });
    expect(text('3')).toBe('Package approved. You may book all 3 hotels.');
    expect(text('1')).toBe('Package approved. You may book the hotel.');
    expect(text(undefined)).toBe('Package approved. You may book its hotels.');
    expect(text('0')).toBe('Package approved. You may book its hotels.');
    expect(text('₹5000')).toBe('Package approved. You may book its hotels.');
    expect(NOTICE_TONE.package_approved).toBe('none');
  });

  it('review_approved and review_returned name the package', () => {
    const text = (kind: 'review_approved' | 'review_returned') =>
      noticeText({ kind, params: { dealReference: 'BX-1001' }, dealReference: 'BX-1001', department: null });
    expect(text('review_approved')).toBe('Accounts approved package BX-1001');
    expect(text('review_returned')).toBe('Accounts returned package BX-1001');
    expect(NOTICE_TONE.review_returned).toBe('urgent');
    expect(NOTICE_TONE.review_approved).toBe('none');
  });
});
