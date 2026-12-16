import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { accountsSectionsFor } from '@/views/accounts-desk/sections';

/*
 * Issues batch 6 (lead decision, 17 December 2026): Accounts › Bills opens only
 * while customer documents is On for a company where the person reads bills
 * (public.bills_area_open, 20261221000760). With the switch Off the menu, the
 * pages and the Bills actions are as they were before batch 6: no link, "not
 * found", a refusal. Fake RPC client, synthetic values only.
 */

// React's cache() memoises per server request only; in tests it must not keep answers between cases.
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));

const { assertBillsOpen, billsClosedRefusal, billsOpenFor } = await import('@/modules/customer-documents/server/bills-gate');

const crm = join(import.meta.dirname, '..', '..');
const read = (path: string) => readFileSync(join(crm, path), 'utf8');
const staffWith = (answer: () => Promise<{ data: unknown; error: unknown }>) => {
  const rpc = vi.fn(answer);
  return { staff: { supabase: { rpc } } as never, rpc };
};

describe('billsOpenFor', () => {
  it('asks public.bills_area_open() and is open only on true', async () => {
    const on = staffWith(async () => ({ data: true, error: null }));
    expect(await billsOpenFor(on.staff)).toBe(true);
    expect(on.rpc).toHaveBeenCalledWith('bills_area_open');
    expect(await billsOpenFor(staffWith(async () => ({ data: false, error: null })).staff)).toBe(false);
    expect(await billsOpenFor(staffWith(async () => ({ data: null, error: null })).staff)).toBe(false);
  });

  it('is closed when the read fails or throws (never opens the area by mistake)', async () => {
    expect(await billsOpenFor(staffWith(async () => ({ data: null, error: { code: 'PGRST202', message: 'x' } })).staff)).toBe(false);
    expect(await billsOpenFor(staffWith(async () => ({ data: true, error: { code: '42501', message: 'x' } })).staff)).toBe(false);
    expect(await billsOpenFor(staffWith(async () => Promise.reject(new Error('network'))).staff)).toBe(false);
  });

  it('assertBillsOpen answers "not found" while closed; billsClosedRefusal refuses the actions', async () => {
    const off = staffWith(async () => ({ data: false, error: null })).staff;
    await expect(assertBillsOpen(off)).rejects.toThrow('NEXT_NOT_FOUND');
    expect(await billsClosedRefusal(off)).toBe('not_authorized');
    const on = staffWith(async () => ({ data: true, error: null })).staff;
    await expect(assertBillsOpen(on)).resolves.toBeUndefined();
    expect(await billsClosedRefusal(on)).toBeNull();
  });
});

describe('the Bills section and pages', () => {
  it('the menu section needs the desk or branch flag and canSeeBills', () => {
    const keys = (v: Parameters<typeof accountsSectionsFor>[0]) => accountsSectionsFor(v).map((s) => s.key);
    expect(keys({ canSeeAccountsDesk: true })).not.toContain('bills');
    expect(keys({ canSeeBranchMoney: true })).not.toContain('bills');
    expect(keys({ canSeeBills: true })).not.toContain('bills');
    expect(keys({ canSeeAccountsDesk: true, canSeeBills: true })).toContain('bills');
    expect(keys({ canSeeBranchMoney: true, canSeeBills: true })).toContain('bills');
  });

  it('layout, list and pilot page call assertBillsOpen; the pilot export checks billsOpenFor; no static gate is left', () => {
    for (const f of ['layout.tsx', 'page.tsx', 'pilot/page.tsx']) {
      expect(read(`src/app/app/accounts/documents/${f}`), f).toMatch(/await assertBillsOpen\(staff\)/);
    }
    expect(read('src/app/app/accounts/documents/pilot/export/route.ts')).toMatch(/if \(!\(await billsOpenFor\(staff\)\)\) return notFound\(\);/);
    for (const f of ['layout.tsx', 'page.tsx', 'pilot/page.tsx', 'pilot/export/route.ts']) {
      expect(read(`src/app/app/accounts/documents/${f}`), f).not.toMatch(/assertAreaOpen\('customer_documents'\)/);
    }
  });

  it('every Bills action refuses while closed, right after requireStaff()', () => {
    const files: Array<[string, number]> = [
      ['src/modules/customer-documents/server/official-refs-actions.ts', 5],
      ['src/modules/customer-documents/server/flight-split-actions.ts', 1],
      ['src/modules/customer-documents/server/actions.ts', 1],
    ];
    for (const [file, n] of files) {
      const gated = read(file).match(/const staff = await requireStaff\(\);\n\s*\/\/[^\n]*\n\s*if \(await billsClosedRefusal\(staff\)\) return fail\('not_authorized'\);/g) ?? [];
      expect(gated.length, file).toBe(n);
    }
  });

  it('the frame, Home and the Accounts strip read the flag (loadBillsFlag) and hand it to the bell', () => {
    const layout = read('src/app/app/layout.tsx');
    expect(layout).toMatch(/loadBillsFlag\(staff, financeEntities\)/);
    expect(layout).toMatch(/billsOpen: canSeeBills,/);
    expect(layout).toMatch(/canSeeBills,\n/);
    expect(read('src/app/app/page.tsx')).toMatch(/loadBillsFlag\(staff, financeEntities\)/);
    expect(read('src/app/app/accounts/section-viewer.ts')).toMatch(/loadBillsFlag\(staff, financeEntities\)/);
  });
});
