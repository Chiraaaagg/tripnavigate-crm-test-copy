import 'server-only';
import { z } from 'zod';
import { asRpcClient, type RpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { OFFICIAL_RESULTS, invokeOfficial, parseOfficial } from './official-refs';

/**
 * Billing S4 (agent D): the Bills screen grouped by Deal and the Deal bill
 * summary (migration 20261215000550), under the staff member's OWN session.
 * The database fences both reads and returns null for anyone who may not
 * read them (Purchase, Flight and Visa never).
 *
 * File name: the S4 file set is official-refs*.ts and pilot-*.ts; the lead
 * may rename this file when the billing contract is frozen.
 */

const paise = z.string().regex(/^-?\d{1,18}$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const BillRowSchema = z
  .object({
    documentId: z.uuid(),
    kind: z.enum(['invoice', 'credit_note']),
    status: z.enum(['draft', 'released', 'replaced', 'cancelled', 'discarded']),
    number: z.string().nullable(),
    svcCode: z.string().nullable(),
    forText: z.string().nullable(),
    totalPaise: paise,
    issueDate: isoDate.nullable(),
    creditsDocumentId: z.uuid().nullable(),
    replacesDocumentId: z.uuid().nullable(),
    holdReasons: z.array(z.string()).nullable(),
    costState: z.enum(['known', 'not_known', 'not_shown']).nullable(),
    costPaise: paise.nullable(),
    differencePaise: paise.nullable(),
    official: z
      .object({
        result: z.enum(OFFICIAL_RESULTS),
        invoiceRefs: z.array(z.string()),
        differencePaise: paise.nullable(),
        daysWaiting: z.number().int().nonnegative().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type BillRow = z.infer<typeof BillRowSchema>;

export const BILL_LIST_SHOW = ['all', 'not_paired', 'no_cost', 'held'] as const;
export type BillListShow = (typeof BILL_LIST_SHOW)[number];
export type BillListFilter = { show?: BillListShow; q?: string; branchId?: string };

export const BillsByDealSchema = z
  .object({
    items: z.array(
      z
        .object({
          dealId: z.uuid(),
          dealReference: z.string(),
          branchId: z.uuid(),
          branchName: z.string(),
          viewer: z.enum(['accounts', 'manager']),
          billedPaise: paise,
          receivedPaise: paise,
          balancePaise: paise,
          bills: z.array(BillRowSchema),
        })
        .strict(),
    ),
    hasMore: z.boolean(),
    nextAfter: z.string().nullable(),
  })
  .strict();
export type BillsByDeal = z.infer<typeof BillsByDealSchema>;

export const DealBillSummarySchema = z
  .object({
    dealId: z.uuid(),
    dealReference: z.string(),
    viewer: z.enum(['accounts', 'manager', 'sales']),
    bills: z.array(BillRowSchema),
    billedPaise: paise,
    receivedPaise: paise,
    balancePaise: paise,
    plan: z
      .object({
        basis: z.enum(['approved', 'awaiting_review']).nullable(),
        instalments: z.array(
          z
            .object({
              seq: z.number().int().positive(),
              label: z.string(),
              dueDate: isoDate,
              amountPaise: paise,
              paidPaise: paise,
              state: z.enum(['paid', 'part_paid', 'not_paid']),
            })
            .strict(),
        ),
      })
      .strict(),
  })
  .strict();
export type DealBillSummary = z.infer<typeof DealBillSummarySchema>;

export async function readBillsByDeal(client: RpcClient, filter: BillListFilter, after: string | null, limit = 25): Promise<BillsByDeal | null> {
  const fn = 'bills_by_deal';
  const f: Record<string, string> = {};
  if (filter.show && filter.show !== 'all') f.show = filter.show;
  if (filter.q && filter.q.trim() !== '') f.q = filter.q.trim().slice(0, 60);
  if (filter.branchId) f.branchId = filter.branchId;
  return parseOfficial(fn, BillsByDealSchema.nullable(), await invokeOfficial(client, fn, { p_filter: f, p_after: after, p_limit: limit }));
}

export async function readDealBillSummary(client: RpcClient, dealId: string): Promise<DealBillSummary | null> {
  const fn = 'deal_bill_summary';
  return parseOfficial(fn, DealBillSummarySchema.nullable(), await invokeOfficial(client, fn, { p_deal_id: dealId }));
}

export function loadBillsByDeal(staff: StaffContext, filter: BillListFilter, after: string | null, limit = 25): Promise<BillsByDeal | null> {
  return readBillsByDeal(asRpcClient(staff.supabase), filter, after, limit);
}

export function loadDealBillSummary(staff: StaffContext, dealId: string): Promise<DealBillSummary | null> {
  return readDealBillSummary(asRpcClient(staff.supabase), dealId);
}
