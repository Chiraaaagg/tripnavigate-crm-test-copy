import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HIDDEN_AREAS, isHiddenAddress } from '@/app/app/hidden-areas';
import { accountsDeskLinks, homeWorkRoles, shellPermissions } from '@/app/app/shell-permissions';
import {
  currentMenuKey,
  groupCount,
  type MenuCountRoles,
  type MenuCounts,
  mayOpenAddress,
  maySeeSection,
  menuCountReads,
  menuCountsFrom,
  menuFor,
  reachableAddresses,
  sectionsFor,
  type SectionsViewer,
} from '@/app/app/sections';
import { FOLD_STORAGE_KEY, isGroupOpen, parseFoldedGroups, withGroupFolded } from '@/components/NavLinks';
import { isTypingTarget, opensQuickSearch } from '@/components/ui/quick-search';
import type { RolePermissionFact } from '@/modules/access/policy';
import type { MyWorkCounts } from '@/modules/fulfilment/contracts';
import type { StaffContext } from '@/modules/identity/server/session';
import type { SupplierMoneyHomeCounts } from '@/modules/supplier-money/contracts';
import { frameScopeLine, type ShellViewer } from '@/views/StaffShell';
import { legacyMenuHrefs } from './helpers/legacy-menu';

/**
 * UX redesign R1 (build plan 4.4, CQ-7): the one "sections this person may
 * see" function (src/app/app/sections.ts), the menu counts, the group fold
 * state and the quick search key. The menu must offer every person exactly
 * the addresses the menu offered before R1 (legacyMenuHrefs, a frozen copy):
 * the old flags were each written to match their page's own gate, so the
 * regrouping adds no link to a page that refuses the person and loses none.
 *
 * Declutter (build contract sections 2 and 3, owner 3 December 2026): the
 * hidden areas (src/app/app/hidden-areas.ts) leave the menu. The oracle stays
 * frozen; the menu must now offer exactly its addresses less the hidden ones,
 * so the declutter removes links and adds none.
 */

const HC = 'entity-holiday-chacha';
const B = 'entity-synthetic-b';
const app = join(resolve(dirname(fileURLToPath(import.meta.url)), '../..'), 'src/app');

const ROLE_PERMISSIONS: RolePermissionFact[] = [
  { roleCode: 'sales', permissionCode: 'deal.read', scope: 'own' },
  { roleCode: 'purchase', permissionCode: 'purchase_task.read', scope: 'own' },
  { roleCode: 'manager', permissionCode: 'deal.read', scope: 'entity' },
  { roleCode: 'accounts', permissionCode: 'deal.read', scope: 'own' },
  { roleCode: 'super_admin', permissionCode: 'staff.manage', scope: 'entity' },
  { roleCode: 'super_admin', permissionCode: 'access.grant', scope: 'entity' },
  { roleCode: 'super_admin', permissionCode: 'integration.manage', scope: 'entity' },
];
const ROLES = ['sales', 'purchase', 'manager', 'accounts', 'super_admin', 'flight', 'visa'] as const;

function staff(roles: Array<{ roleCode: string; legalEntityId?: string; branchId?: string }>): StaffContext {
  const memberships = roles.map((r) => ({
    legalEntityId: r.legalEntityId ?? HC,
    legalEntityName: r.legalEntityId === B ? 'Synthetic Entity B' : 'Synthetic Entity HC',
    branchId: r.branchId ?? 'jdh',
    branchName: r.branchId === 'del' ? 'Delhi' : 'Jodhpur',
    isHeadOffice: false,
    roleCode: r.roleCode,
    roleName: r.roleCode,
  }));
  return {
    userId: 'u',
    email: 'u@example.test',
    displayName: 'Synthetic Person',
    memberships,
    access: {
      userId: 'u',
      memberships: memberships.map((m) => ({ legalEntityId: m.legalEntityId, branchId: m.branchId, roleCode: m.roleCode })),
      rolePermissions: ROLE_PERMISSIONS,
      grants: [],
    },
    supabase: {} as StaffContext['supabase'],
  };
}

/** The viewer exactly as the layout builds it. */
function viewerOf(s: StaffContext, finance: string[]): ShellViewer {
  return { displayName: 'x', primaryRole: '', primaryBranch: '', ...shellPermissions(s, finance), ...accountsDeskLinks(s, finance) };
}

/** Every role combination (128), each with finance on and off, and with the first role in a second company. */
function everyPerson(): Array<{ name: string; viewer: ShellViewer }> {
  const out: Array<{ name: string; viewer: ShellViewer }> = [];
  for (let mask = 1; mask < 2 ** ROLES.length; mask += 1) {
    const roles = ROLES.filter((_, i) => mask & (1 << i));
    for (const finance of [[HC], []]) {
      for (const split of [false, true]) {
        const s = staff(roles.map((roleCode, i) => ({ roleCode, legalEntityId: split && i === 0 ? B : HC, branchId: i % 2 ? 'del' : 'jdh' })));
        out.push({ name: `${roles.join('+')}${finance.length ? '' : ' (finance off)'}${split ? ' (two companies)' : ''}`, viewer: viewerOf(s, finance) });
      }
    }
  }
  return out;
}

const PEOPLE = everyPerson();

/**
 * True when the address segments lead to a page.tsx. A route group folder such as "(list)" or
 * "(queue)" does not add to the address, so it may sit at any level (R3: /app/purchase/(queue)/payments).
 */
function hasPage(dir: string, segments: string[]): boolean {
  if (!existsSync(dir)) return false;
  const groups = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\(.+\)$/.test(e.name))
    .map((e) => join(dir, e.name));
  const [first, ...rest] = segments;
  if (first === undefined) return existsSync(join(dir, 'page.tsx')) || groups.some((g) => hasPage(g, []));
  return hasPage(join(dir, first), rest) || groups.some((g) => hasPage(g, segments));
}

describe('sectionsFor: the one list of sections a person may see', () => {
  it(`offers each of ${PEOPLE.length} role combinations exactly the addresses the menu offered before R1, less the hidden areas (no new link, no open one lost)`, () => {
    const wrong: string[] = [];
    // Issues batch 6: each person also with Bills open (canSeeBills, public.bills_area_open).
    for (const { name: base, viewer: plain } of PEOPLE) for (const canSeeBills of [false, true]) {
      const viewer = { ...plain, canSeeBills };
      const name = `${base}${canSeeBills ? ' (Bills open)' : ''}`;
      const now = [...reachableAddresses(viewer)].sort();
      // Payment approval (batch 3): Accounts · Supplier payments is no longer a hidden area; its link follows
      // the runtime flag canSeeSupplierPayments (counts.open), which the legacy menu did not have. Issues batch 6:
      // the same for Accounts · Bills (/app/accounts/documents) and the runtime flag canSeeBills.
      const before = [
        ...new Set(
          legacyMenuHrefs(viewer).filter(
            (h) =>
              !isHiddenAddress(h) &&
              (h !== '/app/accounts/supplier-payments' || !!viewer.canSeeSupplierPayments) &&
              (h !== '/app/accounts/documents' || !!viewer.canSeeBills),
          ),
        ),
      ].sort();
      if (JSON.stringify(now) !== JSON.stringify(before)) wrong.push(`${name}: now ${now.join(' ')} | before ${before.join(' ')}`);
    }
    expect(wrong).toEqual([]);
  });

  it('every link and every Accounts section tab is an existing page', () => {
    const all = new Set(PEOPLE.flatMap((p) => reachableAddresses(p.viewer)));
    for (const href of all) {
      expect(hasPage(app, href.replace(/^\//, '').split('/')), `${href} has a page`).toBe(true);
    }
  });

  it('never gives a desk-only person (Purchase, Flight, Visa) an Accounts section, Leads or Quotations (money fence)', () => {
    for (const roles of [['purchase'], ['flight'], ['visa'], ['purchase', 'flight', 'visa']]) {
      for (const finance of [[HC], []]) {
        const links = sectionsFor(viewerOf(staff(roles.map((roleCode) => ({ roleCode }))), finance));
        expect(links.filter((l) => l.group === 'accounts'), roles.join('+')).toEqual([]);
        expect(links.map((l) => l.href), roles.join('+')).not.toContain('/app/leads');
        expect(links.map((l) => l.href), roles.join('+')).not.toContain('/app/quotations');
      }
    }
  });

  it('declutter: no person gets a link, tab, page tab or prefix under a hidden area', () => {
    const wrong: string[] = [];
    for (const { name, viewer } of PEOPLE) {
      for (const l of sectionsFor(viewer)) {
        for (const href of [l.href, ...(l.tabs ?? []), ...(l.pageTabs ?? []), ...(l.prefixes ?? [])]) {
          if (isHiddenAddress(href)) wrong.push(`${name}: ${l.key} ${href}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('declutter: the menu per role is the one in build contract section 3', () => {
    const labels = (roles: string[], finance = [HC], extra: Partial<ShellViewer> = {}) =>
      menuFor({ ...viewerOf(staff(roles.map((roleCode) => ({ roleCode }))), finance), ...extra }).groups.map((g) => [g.label, g.links.map((l) => l.label)]);
    expect(labels(['sales'])).toEqual([
      ['', ['Home']],
      ['Sales', ['Leads', 'Deals']],
    ]);
    expect(labels(['purchase'])).toEqual([
      ['', ['Home']],
      ['', ['Deals']],
      ['Desks', ['Purchase tasks', 'Suppliers']],
    ]);
    expect(labels(['flight'])).toEqual([
      ['', ['Home']],
      ['', ['Deals']],
      ['', ['Flight tasks']],
    ]);
    expect(labels(['visa'])).toEqual([
      ['', ['Home']],
      ['', ['Deals']],
      ['', ['Visa and passport tasks']],
    ]);
    expect(labels(['accounts'])).toEqual([
      ['', ['Home']],
      ['', ['Deals']],
      ['Accounts', ['Packages to approve', 'Customer payments']],
    ]);
    expect(labels(['manager'])).toEqual([
      ['', ['Home', 'Approvals']],
      ['Sales', ['Leads', 'Deals']],
      ['Desks', ['Purchase tasks', 'Flight tasks', 'Visa and passport tasks', 'Suppliers']],
    ]);
    // Issues batch 6 (contract section 9): while Bills is open (customer documents On, canSeeBills) Accounts gets
    // it as a third link, and the branch Manager reads it (view only), alone in the Accounts group. Sales never.
    expect(labels(['accounts'], [HC], { canSeeBills: true })).toEqual([
      ['', ['Home']],
      ['', ['Deals']],
      ['Accounts', ['Packages to approve', 'Customer payments', 'Bills']],
    ]);
    expect(labels(['manager'], [HC], { canSeeBills: true })).toEqual([
      ['', ['Home', 'Approvals']],
      ['Sales', ['Leads', 'Deals']],
      ['Desks', ['Purchase tasks', 'Flight tasks', 'Visa and passport tasks', 'Suppliers']],
      ['', ['Bills']],
    ]);
    expect(labels(['sales'], [HC], { canSeeBills: true }).flatMap(([, l]) => l)).not.toContain('Bills');
    // No "Bills" (while closed), "Reports", Quotations, Dues, Payment requests or Rate contracts link for anyone.
    // QU5: Notices shows only where the frame has a notices config (canSeeNotices, tested below), never from the
    // role flags.
    const every = new Set(PEOPLE.flatMap((p) => sectionsFor(p.viewer).map((l) => l.label)));
    for (const gone of ['Bills', 'Notices', 'Reports', 'Quotations', 'Itineraries', 'Dues', 'Payment requests', 'Rate contracts', 'To check', 'Money in', 'Money out', 'Cash and bank', 'Records', 'Tally']) {
      expect(every.has(gone), gone).toBe(false);
    }
    // No Purchase tasks for Sales.
    expect(labels(['sales']).flatMap(([, l]) => l)).not.toContain('Purchase tasks');
  });

  it('QU5: the frame with a notices config adds Notices right after Approvals, counted as "unread"; desks count "waiting"', () => {
    for (const { name, viewer } of PEOPLE) {
      const links = sectionsFor({ ...viewer, canSeeNotices: true });
      const keys = links.map((l) => l.key);
      const notices = links.find((l) => l.key === 'notices');
      expect(notices, name).toMatchObject({ href: '/app/notices', label: 'Notices', group: 'top', icon: 'bell', countWord: 'unread' });
      expect(keys.indexOf('notices'), name).toBe(keys.indexOf('approvals') >= 0 ? keys.indexOf('approvals') + 1 : keys.indexOf('home') + 1);
      expect(mayOpenAddress({ ...viewer, canSeeNotices: true }, '/app/notices'), name).toBe(true);
      expect(sectionsFor(viewer).some((l) => l.key === 'notices'), name).toBe(false);
    }
    const purchase = PEOPLE.flatMap((p) => sectionsFor(p.viewer)).find((l) => l.key === 'purchase');
    expect(purchase?.countWord).toBe('waiting');
  });

  it('puts each link in its group, in order: top, Sales, Desks, Accounts, then Settings', () => {
    const order = ['top', 'sales', 'desks', 'accounts', 'settings'];
    for (const { name, viewer } of PEOPLE) {
      const groups = sectionsFor(viewer).map((l) => order.indexOf(l.group));
      expect(groups, name).toEqual([...groups].sort((a, b) => a - b));
      const keys = sectionsFor(viewer).map((l) => l.key);
      expect(new Set(keys).size, name).toBe(keys.length);
    }
  });

  it('Accounts: Packages to approve, Customer payments and (issues batch 6, while open) Bills; hidden pages mark no link current', () => {
    expect(sectionsFor(viewerOf(staff([{ roleCode: 'accounts' }]), [HC])).some((l) => l.key === 'accounts:bills')).toBe(false);
    const v = { ...viewerOf(staff([{ roleCode: 'accounts' }]), [HC]), canSeeBills: true };
    const accounts = sectionsFor(v).filter((l) => l.group === 'accounts');
    expect(accounts.map((l) => [l.key, l.label, l.href])).toEqual([
      ['accounts:to-check', 'Packages to approve', '/app/accounts'],
      ['accounts:customer-payments', 'Customer payments', '/app/accounts/claims'],
      ['accounts:bills', 'Bills', '/app/accounts/documents'],
    ]);
    const links = sectionsFor(v);
    expect(currentMenuKey(links, '/app/accounts/documents?show=held')).toBe('accounts:bills');
    expect(currentMenuKey(links, '/app/accounts/documents/pilot')).toBe('accounts:bills');
    expect(currentMenuKey(links, '/app/accounts')).toBe('accounts:to-check');
    expect(currentMenuKey(links, '/app/accounts/deals/BX-1')).toBe('accounts:to-check');
    expect(currentMenuKey(links, '/app/accounts/claims')).toBe('accounts:customer-payments');
    expect(currentMenuKey(links, '/app')).toBe('home');
    for (const hidden of ['/app/accounts/customers/C-1', '/app/accounts/supplier-invoices', '/app/accounts/small-balances/monthly', '/app/accounts/destinations', '/app/purchase/rate-contracts/RC-1']) {
      expect(currentMenuKey(links, hidden), hidden).toBeUndefined();
    }
  });

  it('Sales with Dues of their own Deals: no Dues link and no Accounts group (Dues is hidden)', () => {
    const v = viewerOf(staff([{ roleCode: 'sales' }]), [HC]);
    expect(v.canSeeOwnDues).toBe(true);
    const menu = menuFor(v);
    expect(menu.groups.map((g) => g.key)).toEqual(['top', 'sales']);
    expect(menu.groups[1]!.links.map((l) => l.label)).toEqual(['Leads', 'Deals']);
  });

  it('a group with one link has no heading; with more it has its name', () => {
    const purchase = menuFor(viewerOf(staff([{ roleCode: 'flight' }]), [HC]));
    expect(purchase.groups.map((g) => [g.key, g.label])).toEqual([
      ['top', ''],
      ['sales', ''],
      ['desks', ''],
    ]);
    // Declutter: the Manager's view-only Accounts tabs (dues, small balances, records) are hidden. Issues batch 6:
    // while Bills is open it is the one link of the Manager's Accounts group, so that group has no heading.
    const manager = menuFor(viewerOf(staff([{ roleCode: 'manager' }]), [HC]));
    expect(manager.groups.map((g) => g.label)).toEqual(['', 'Sales', 'Desks']);
    const managerBills = menuFor({ ...viewerOf(staff([{ roleCode: 'manager' }]), [HC]), canSeeBills: true });
    expect(managerBills.groups.map((g) => g.label)).toEqual(['', 'Sales', 'Desks', '']);
  });

  it('maySeeSection and mayOpenAddress give the menu’s answer for Home and page gates', () => {
    const purchase = viewerOf(staff([{ roleCode: 'purchase' }]), [HC]);
    expect(maySeeSection(purchase, 'purchase')).toBe(true);
    expect(maySeeSection(purchase, 'accounts:to-check')).toBe(false);
    expect(mayOpenAddress(purchase, '/app/purchase/T-1?tab=work')).toBe(true);
    expect(mayOpenAddress(purchase, '/app/accounts/claims')).toBe(false);
    expect(mayOpenAddress(purchase, '/app/leads')).toBe(false);
    const accounts = viewerOf(staff([{ roleCode: 'accounts' }]), [HC]);
    expect(mayOpenAddress(accounts, '/app/accounts/claims')).toBe(true);
    expect(mayOpenAddress(accounts, '/app/accounts/deals/BX-1')).toBe(true);
    expect(mayOpenAddress(accounts, '/app')).toBe(true);
    expect(mayOpenAddress(accounts, '/app/approvals')).toBe(false);
    // Declutter: a hidden address under an open link's prefix is never offered.
    expect(mayOpenAddress(accounts, '/app/accounts/dues')).toBe(false);
    expect(mayOpenAddress(accounts, '/app/accounts/customers/C-1')).toBe(false);
    expect(mayOpenAddress(accounts, '/app/accounts/records?kinds=receipt')).toBe(false);
  });

  it('declutter: Quotations and Itineraries are not reachable for anyone, and every hidden prefix fails mayOpenAddress', () => {
    const sales = viewerOf(staff([{ roleCode: 'sales' }]), [HC]);
    const links = sectionsFor(sales);
    expect(links.map((l) => l.label)).not.toContain('Itineraries');
    expect(links.map((l) => l.label)).not.toContain('Quotations');
    expect(reachableAddresses(sales)).not.toContain('/app/itineraries');
    expect(reachableAddresses(sales)).not.toContain('/app/quotations');
    expect(currentMenuKey(links, '/app/quotations/new')).toBeUndefined();
    const examples = HIDDEN_AREAS.flatMap((a) => a.prefixes.map((p) => p.replace(/\[[^\]]+\]/g, 'X-1')));
    for (const { name, viewer } of PEOPLE) {
      for (const href of examples) expect(mayOpenAddress(viewer, href), `${name} ${href}`).toBe(false);
    }
  });
});

describe('menu counts from the existing reads', () => {
  const NONE: MenuCountRoles = { bookings: false, purchase: false, flight: false, visa: false, accounts: false, branchManager: false };
  const work = (extra: Partial<MyWorkCounts>): MyWorkCounts => ({
    waitingForMe: 0,
    returnedToMe: 0,
    missingDetails: 0,
    intakeNeeded: 0,
    receiptsToVerify: null,
    requestsToApprove: null,
    ...extra,
  });
  const money = (extra: Partial<SupplierMoneyHomeCounts>): SupplierMoneyHomeCounts => ({
    requestsToApprove: null,
    purchaseTasksNotTaken: null,
    purchaseWaitingForGoAhead: null,
    purchaseCostsWaitingForManager: null,
    paymentRequestsReturned: null,
    supplierInvoicesMissing: null,
    goAheadToApprove: null,
    supplierPaymentsToApprove: null,
    supplierPaymentsToRecord: null,
    supplierPaymentsToVerify: null,
    supplierDocumentsToReview: null,
    fundingToApprove: null,
    fundingToRecover: null,
    managerApprovals: null,
    flightFaresToApprove: null,
    flightPaymentsReturned: null,
    flightPaymentsMissing: null,
    ...extra,
  });

  it('Accounts: Packages to approve counts the bookings waiting; Customer payments adds reported payments and receipts still recorded; no hidden list has a count', () => {
    const counts = menuCountsFrom(
      {
        myWork: work({ waitingForMe: 4, receiptsToVerify: 2, claimsToProcess: 1, expensesToReview: 3 }),
        supplierMoney: money({ goAheadToApprove: 3, supplierPaymentsToApprove: 1, supplierPaymentsToRecord: 2, supplierDocumentsToReview: 5, fundingToApprove: 1, fundingToRecover: 1 }),
      },
      { ...NONE, accounts: true },
    );
    expect(counts).toEqual({ '/app/accounts': 4, '/app/accounts/claims': 3 });
    // With Sales too, waitingForMe mixes roles: Packages has no count rather than a wrong one.
    expect(menuCountsFrom({ myWork: work({ waitingForMe: 4, receiptsToVerify: 2 }) }, { ...NONE, accounts: true, bookings: true })).toEqual({ '/app/accounts/claims': 2 });
  });

  it('a failed read shows "count not known" only on the lists it would have counted; a null count shows nothing', () => {
    const counts = menuCountsFrom({ myWork: 'failed', supplierMoney: money({ goAheadToApprove: null }) }, { ...NONE, accounts: true });
    expect(counts['/app/accounts']).toBe('unknown');
    expect(counts['/app/accounts/claims']).toBe('unknown');
    expect(counts['/app/accounts/go-ahead']).toBeUndefined();
    expect(menuCountsFrom({ myWork: work({ claimsToProcess: null, receiptsToVerify: null }) }, { ...NONE, accounts: true, bookings: true })).toEqual({});
    expect(menuCountsFrom({ flight: 'failed' }, { ...NONE, flight: true })).toEqual({ '/app/flight': 'unknown' });
  });

  it('each desk gets only its own count; a Purchase person never gets an Accounts or Approvals count', () => {
    const src = {
      myWork: work({ waitingForMe: 9, receiptsToVerify: 2, visaTasksWaiting: 4, quotationDraftsToFinish: 1 }),
      supplierMoney: money({ purchaseTasksNotTaken: 3, goAheadToApprove: 7, managerApprovals: 9 }),
      flight: { flightDealsNotTaken: 2, flightDealsMine: 1 },
      approvals: { costs: 1, fares: 0, cancellations: 1, changes: 0, total: 2 },
    };
    // QF desk counts: Purchase is the only queue in waitingForMe here, so the badge is that count (not taken + mine open).
    expect(menuCountsFrom(src, { ...NONE, purchase: true })).toEqual({ '/app/purchase': 9 });
    expect(menuCountsFrom({ ...src, myWork: undefined }, { ...NONE, purchase: true })).toEqual({ '/app/purchase': 3 });
    expect(menuCountsFrom(src, { ...NONE, flight: true })).toEqual({ '/app/flight': 3 });
    expect(menuCountsFrom(src, { ...NONE, visa: true })).toEqual({ '/app/visa': 4 });
    // DC5: the Approvals count is the kept approvals total, never the old supplier-money count.
    expect(menuCountsFrom(src, { ...NONE, branchManager: true })).toEqual({ '/app/approvals': 2 });
    expect(menuCountsFrom({ ...src, approvals: 'failed' }, { ...NONE, branchManager: true })).toEqual({ '/app/approvals': 'unknown' });
    expect(menuCountsFrom({ ...src, approvals: undefined }, { ...NONE, branchManager: true })).toEqual({});
    // Deals has no count (its Home rows overlap, the menu never invents a total); Quotations is hidden.
    expect(menuCountsFrom(src, { ...NONE, bookings: true })).toEqual({});
  });

  it('only the reads a person needs are made (Super Admin and Sales: none)', () => {
    expect(menuCountReads(NONE)).toEqual({ myWork: false, supplierMoney: false, flight: false, approvals: false, supplierPayments: false });
    expect(menuCountReads({ ...NONE, bookings: true })).toEqual({ myWork: false, supplierMoney: false, flight: false, approvals: false, supplierPayments: false });
    expect(menuCountReads({ ...NONE, purchase: true })).toEqual({ myWork: true, supplierMoney: true, flight: false, approvals: false, supplierPayments: false });
    expect(menuCountReads({ ...NONE, accounts: true })).toEqual({ myWork: true, supplierMoney: false, flight: false, approvals: false, supplierPayments: true });
    expect(menuCountReads({ ...NONE, branchManager: true })).toEqual({ myWork: false, supplierMoney: false, flight: false, approvals: true, supplierPayments: false });
    expect(menuCountReads({ ...NONE, flight: true })).toEqual({ myWork: false, supplierMoney: false, flight: true, approvals: false, supplierPayments: false });
    const roles = homeWorkRoles(staff([{ roleCode: 'super_admin' }]), [HC]);
    expect(menuCountReads(roles)).toEqual({ myWork: false, supplierMoney: false, flight: false, approvals: false, supplierPayments: false });
  });

  it('menuFor: each Accounts link shows its own count; a hidden address never gets one', () => {
    const v = { ...viewerOf(staff([{ roleCode: 'accounts' }]), [HC]), canSeeBills: true };
    const counts: MenuCounts = { '/app/accounts': 3, '/app/accounts/go-ahead': 7, '/app/accounts/supplier-invoices': 4, '/app/accounts/claims': 'unknown' };
    const accounts = menuFor(v, counts).groups.find((g) => g.key === 'accounts')!;
    expect(accounts.links.map((l) => [l.key, l.href, l.count])).toEqual([
      ['accounts:to-check', '/app/accounts', 3],
      ['accounts:customer-payments', '/app/accounts/claims', 'unknown'],
      // Issues batch 6: Bills has no count.
      ['accounts:bills', '/app/accounts/documents', null],
    ]);
    // A folded group shows its total; "unknown" only when nothing in it is known.
    expect(groupCount(accounts)).toBe(3);
    expect(groupCount({ links: [{ count: 'unknown' }, { count: null }] as never })).toBe('unknown');
    expect(groupCount({ links: [{ count: null }] as never })).toBeNull();
  });

  it('counts change no link and no group', () => {
    for (const { name, viewer } of PEOPLE.slice(0, 60)) {
      const plain = menuFor(viewer);
      const counted = menuFor(viewer, { '/app/accounts': 'unknown', '/app/purchase': 3, '/app/accounts/funding': 2 });
      expect(counted.groups.map((g) => g.links.map((l) => l.key)), name).toEqual(plain.groups.map((g) => g.links.map((l) => l.key)));
    }
  });
});

describe('menu group fold state (remembered on this device)', () => {
  it('reads only known group keys; anything unreadable means nothing folded', () => {
    expect(FOLD_STORAGE_KEY).toBe('tn-nav-folded');
    expect(parseFoldedGroups('["accounts","desks","nonsense"]')).toEqual(['desks', 'accounts']);
    expect(parseFoldedGroups('{"accounts":true}')).toEqual([]);
    expect(parseFoldedGroups('not json')).toEqual([]);
    expect(parseFoldedGroups(null)).toEqual([]);
    // The top group has no heading and can never be folded.
    expect(parseFoldedGroups('["top"]')).toEqual([]);
  });

  it('folding and unfolding change only that group', () => {
    expect(withGroupFolded([], 'accounts', false)).toEqual(['accounts']);
    expect(withGroupFolded(['accounts'], 'desks', false)).toEqual(['desks', 'accounts']);
    expect(withGroupFolded(['desks', 'accounts'], 'accounts', true)).toEqual(['desks']);
    expect(withGroupFolded(['desks'], 'desks', false)).toEqual(['desks']);
  });

  it('a folded group stays folded, except the group of the current page, which opens until folded again on that page', () => {
    expect(isGroupOpen('desks', ['desks'], 'accounts')).toBe(false);
    expect(isGroupOpen('accounts', ['desks'], 'accounts')).toBe(true);
    expect(isGroupOpen('accounts', ['accounts'], 'accounts')).toBe(true);
    expect(isGroupOpen('accounts', ['accounts'], 'accounts', ['accounts'])).toBe(false);
    expect(isGroupOpen('sales', [], undefined)).toBe(true);
  });
});

describe('quick search "/" key', () => {
  const el = (selector: string | null, editable = false) => ({ isContentEditable: editable, closest: (s: string) => (selector && s.split(', ').includes(selector) ? {} : null) });
  const key = (target: unknown, extra: Partial<KeyboardEvent> = {}) =>
    ({ key: '/', ctrlKey: false, metaKey: false, altKey: false, isComposing: false, defaultPrevented: false, target, ...extra }) as unknown as KeyboardEvent;

  it('opens on "/" from the page, never while typing in a field or with a dialog open', () => {
    expect(opensQuickSearch(key(el(null)), false)).toBe(true);
    for (const field of ['input', 'textarea', 'select', '[role="combobox"]']) expect(opensQuickSearch(key(el(field)), false), field).toBe(false);
    expect(opensQuickSearch(key(el(null, true)), false)).toBe(false);
    expect(opensQuickSearch(key(el(null)), true)).toBe(false);
    expect(opensQuickSearch(key(el(null), { ctrlKey: true }), false)).toBe(false);
    expect(opensQuickSearch(key(el(null), { key: '?' }), false)).toBe(false);
    expect(opensQuickSearch(key(el(null), { isComposing: true }), false)).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});

describe('frame header line (N6)', () => {
  const base: ShellViewer = { displayName: 'x', primaryRole: 'Sales', primaryBranch: 'Jodhpur', canAdministerStaff: false, canManageGrants: false };
  it('one branch: the branch; several: the company name; several companies: "All companies"', () => {
    expect(frameScopeLine(base)).toBe('Jodhpur branch');
    expect(frameScopeLine({ ...base, memberships: [{ roleName: 'Sales', branchName: 'Jodhpur', isHeadOffice: false }, { roleName: 'Accounts', branchName: 'Jodhpur', isHeadOffice: false }] })).toBe('Jodhpur branch');
    expect(
      frameScopeLine({
        ...base,
        memberships: [
          { roleName: 'Sales', branchName: 'Jodhpur', isHeadOffice: true, companyName: 'Holiday Chacha Pvt LTD' },
          { roleName: 'Manager', branchName: 'Delhi', isHeadOffice: false, companyName: 'Holiday Chacha Pvt LTD' },
        ],
      }),
    ).toBe('Holiday Chacha Pvt LTD');
    expect(
      frameScopeLine({
        ...base,
        memberships: [
          { roleName: 'Sales', branchName: 'Jodhpur', isHeadOffice: false, companyName: 'Company A' },
          { roleName: 'Sales', branchName: 'Delhi', isHeadOffice: false, companyName: 'Company B' },
        ],
      }),
    ).toBe('All companies');
    // Older callers without companies fall back to the company name.
    expect(frameScopeLine({ ...base, memberships: [{ roleName: 'Sales', branchName: 'Jodhpur', isHeadOffice: false }, { roleName: 'Sales', branchName: 'Delhi', isHeadOffice: false }] })).toBe('Holiday Chacha Pvt LTD');
  });
});

// Keep the SectionsViewer type honest: the frame's viewer satisfies it.
const _typeCheck: SectionsViewer = viewerOf(staff([{ roleCode: 'sales' }]), [HC]);
void _typeCheck;
