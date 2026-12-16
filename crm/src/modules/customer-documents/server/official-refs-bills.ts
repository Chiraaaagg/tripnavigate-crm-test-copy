import 'server-only';
import { z } from 'zod';
import { asRpcClient, type RpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { OFFICIAL_RESULTS, invokeOfficial, parseOfficial } from './official-refs';

/**
 * Billing S4: the Bills screen grouped by Deal and the Deal bill
 * summary (migration 20261221000750), under the staff member's OWN session.
 *
 * Issues batch 6 (contract 7.2, 10.6, D14): each bill row also carries
 * discountPaise (the discount lines of the bill's services, "0" when none;
 * staff screens only, never on the print view), dealCompleted and
 * dealCompletedAt, autoState (Accounts) and waitingFor ('completed' for a
 * ready group Invoice draft that waits for the Deal to complete). The list
 * filter gains ready (the chip "Ready to release"). Integration: rows also
 * carry billGroupId, costChanged, costCheckedAt and recordedCostPaise (cost
 * keys for Accounts and the branch Manager only), and both reads carry
 * missing[] ("No bill yet", Accounts only).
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
    autoState: z.enum(['ready', 'held']).nullable(),
    waitingFor: z.literal('completed').nullable(),
    discountPaise: paise,
    dealCompleted: z.boolean(),
    dealCompletedAt: z.string().nullable(),
    /** Integration (billing build contract section 4): the bill group (null for a Deal-level document). */
    billGroupId: z.uuid().nullable(),
    /** Accounts and the branch Manager only; null (costChanged false) for the Sales owner. */
    costState: z.enum(['known', 'not_known', 'not_shown']).nullable(),
    costPaise: paise.nullable(),
    differencePaise: paise.nullable(),
    /** The cost recorded when the bill was made ("Check the changed cost"). */
    recordedCostPaise: paise.nullable(),
    costChanged: z.boolean(),
    costCheckedAt: z.string().nullable(),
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

/**
 * A bill group of the approved booking without a draft or released Invoice
 * ("No bill yet"; authz.cdoc_bill_candidates). Accounts only: the reads send
 * an empty array to the branch Manager and the Sales owner.
 */
export const BillMissingSchema = z
  .object({
    billGroupId: z.uuid(),
    svcCode: z.string(),
    groupNo: z.number().int().positive(),
    forText: z.string(),
    totalPaise: paise.nullable(),
    holds: z.array(z.string()),
  })
  .strict();
export type BillMissing = z.infer<typeof BillMissingSchema>;

export const BILL_LIST_SHOW = ['all', 'not_paired', 'no_cost', 'held'] as const;
export type BillListShow = (typeof BILL_LIST_SHOW)[number];
export type BillListFilter = { show?: BillListShow; q?: string; branchId?: string; ready?: boolean };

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
          missing: z.array(BillMissingSchema),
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
    dealCompleted: z.boolean(),
    dealCompletedAt: z.string().nullable(),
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
    missing: z.array(BillMissingSchema),
  })
  .strict();
export type DealBillSummary = z.infer<typeof DealBillSummarySchema>;

export async function readBillsByDeal(client: RpcClient, filter: BillListFilter, after: string | null, limit = 25): Promise<BillsByDeal | null> {
  const fn = 'bills_by_deal';
  const f: Record<string, string | boolean> = {};
  if (filter.show && filter.show !== 'all') f.show = filter.show;
  if (filter.q && filter.q.trim() !== '') f.q = filter.q.trim().slice(0, 60);
  if (filter.branchId) f.branchId = filter.branchId;
  if (filter.ready) f.ready = true;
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
