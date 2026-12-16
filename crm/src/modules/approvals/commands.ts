import { z } from 'zod';
import type { RpcClient, RpcError } from '@/modules/fulfilment/commands';

/**
 * Typed wrapper for public.manager_approvals_kept()
 * (20261214000500_dc_manager_approvals_narrow.sql). Runs under the staff
 * member's own session; the database authorizes (an active branch Manager,
 * anyone else 42501 not_authorized). The response is zod-validated (unknown
 * keys are stripped); anything unexpected throws ApprovalsReadError with
 * code null (fail closed). Database messages never reach the browser.
 *
 * The two item schemas repeat the cost and fare items of
 * ManagerApprovalsSchema (src/modules/supplier-money/commands.ts), whose
 * shape the new read keeps exactly (build contract 6.1).
 *
 * Payment approval (contract batch 3, 6.6): the read adds `supplierPayments`
 * (pending Purchase payment requests of the Manager's branch) and
 * `counts.supplierPayments`, included in `counts.total`. A reply without them
 * (before the PA migrations) reads as no rows and 0.
 */

const SESSION_STATES = new Set(['PGRST301', 'PGRST302', 'PGRST303', '401']);

export type ApprovalsReadErrorCode = 'not_authorized' | 'invalid_input' | 'session';

export class ApprovalsReadError extends Error {
  override name = 'ApprovalsReadError';
  constructor(
    readonly command: string,
    readonly code: ApprovalsReadErrorCode | null,
    readonly sqlState: string | null,
  ) {
    super(`${command} failed${sqlState ? ` (${sqlState})` : ''}${code ? `: ${code}` : ''}`);
  }
}

export function mapApprovalsError(error: RpcError): ApprovalsReadErrorCode | null {
  const state = error.code ?? '';
  if (SESSION_STATES.has(state)) return 'session';
  if (state === '42501' && (error.message ?? '').trim() === 'not_authorized') return 'not_authorized';
  if (state === '22023' && (error.message ?? '').trim() === 'invalid_input') return 'invalid_input';
  return null;
}

const paise = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);
const timestamp = z.string().min(1).refine((v) => !Number.isNaN(Date.parse(v)));
const nullableText = z.string().nullable();
const count = z.number().int().nonnegative();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const CostAboveBudgetSchema = z.object({
  taskId: z.uuid(),
  dealReference: z.string(),
  serviceTitle: z.string(),
  supplierName: nullableText,
  versionNo: z.number().int().positive(),
  amountPaise: paise,
  budgetPaise: paise,
  proposedAt: timestamp,
  proposedByName: nullableText,
  canApprove: z.boolean(),
  contractState: z.enum(['none', 'matches', 'differs', 'ended']).optional().transform((v) => v ?? 'none'),
  contractTotalPaise: paise.nullable().optional().transform((v) => v ?? null),
  contractDeviationReason: nullableText.optional().transform((v) => v ?? null),
});

const FlightFareSchema = z.object({
  approvalId: z.uuid(),
  dealId: z.uuid(),
  dealReference: z.string(),
  flightTitles: z.array(z.string()),
  supplierName: nullableText,
  batchSupplierCostPaise: paise,
  projectedSupplierCostPaise: paise,
  budgetPaise: paise.nullable(),
  requestedAt: timestamp,
  requestedByName: nullableText,
  rowVersion: z.number().int().positive(),
  canApprove: z.boolean(),
});

/** PA (contract batch 3, 6.6): one pending supplier payment request. */
const SupplierPaymentSchema = z.object({
  id: z.uuid(),
  refNo: z.string().regex(/^SP-[0-9]{4}-[0-9]{6}$/),
  rowVersion: z.number().int().positive(),
  dealId: z.uuid(),
  dealReference: z.string(),
  taskId: z.uuid(),
  // The read joins the task title, service type and supplier name; a missing one reads as words, never a failed page.
  serviceTitle: nullableText.transform((v) => v ?? 'Service'),
  serviceType: nullableText.transform((v) => v ?? ''),
  supplierName: nullableText.transform((v) => v ?? 'Supplier not recorded'),
  part: z.enum(['deposit', 'balance', 'full']),
  amountPaise: paise,
  agreedCostPaise: paise.nullable(),
  alreadyPaidPaise: paise,
  dueDate: isoDate.nullable(),
  note: nullableText,
  billEvidenceId: z.uuid().nullable(),
  customerMoneyCovers: z.boolean(),
  requestedByName: nullableText,
  requestedAt: timestamp,
  canDecide: z.boolean(),
  // Review fix: why canDecide is false. An unknown or missing reason reads as null (the screen then says
  // only that another Manager decides).
  cannotDecideReason: z.enum(['own_request', 'holds_purchase', 'finance_gate', 'not_branch_manager']).nullable().optional().catch(null)
    .transform((v) => v ?? null),
});

export const KeptApprovalsSchema = z
  .object({
    costsAboveBudget: z.array(CostAboveBudgetSchema),
    flightFares: z.array(FlightFareSchema),
    supplierPayments: z
      .array(SupplierPaymentSchema)
      .optional()
      .transform((v) => v ?? []),
    counts: z.object({
      costs: count,
      fares: count,
      cancellations: count,
      changes: count,
      supplierPayments: count.optional().transform((v) => v ?? 0),
      total: count,
    }),
  })
  .refine((r) => r.counts.total === r.counts.costs + r.counts.fares + r.counts.cancellations + r.counts.changes + r.counts.supplierPayments, {
    path: ['counts', 'total'],
    message: 'total is not the sum of the counts',
  });
export type KeptApprovalsRecord = z.output<typeof KeptApprovalsSchema>;

/** manager_approvals_kept(): the cost, fare and supplier payment rows and the five counts. */
export async function managerApprovalsKept(client: RpcClient): Promise<KeptApprovalsRecord> {
  const fn = 'manager_approvals_kept';
  let result: { data: unknown; error: RpcError | null };
  try {
    result = await client.rpc(fn, {});
  } catch {
    throw new ApprovalsReadError(fn, null, null);
  }
  if (result.error) throw new ApprovalsReadError(fn, mapApprovalsError(result.error), result.error.code ?? null);
  const parsed = KeptApprovalsSchema.safeParse(result.data);
  if (!parsed.success) throw new ApprovalsReadError(fn, null, null);
  return parsed.data;
}

/**
 * QU5 (contract-batch5-queues.md 4.4): public.manager_approvals_decided(p_days)
 * (20261220000200). The raw reply is returned for the DTO (dto.ts
 * toDecidedApprovalsView), which keeps exactly the allowlisted keys and drops
 * rows of an unknown kind. A reply that is not an object with an items array
 * throws ApprovalsReadError with code null (fail closed).
 */
export async function managerApprovalsDecided(client: RpcClient, days = 30): Promise<unknown> {
  const fn = 'manager_approvals_decided';
  let result: { data: unknown; error: RpcError | null };
  try {
    result = await client.rpc(fn, { p_days: days });
  } catch {
    throw new ApprovalsReadError(fn, null, null);
  }
  if (result.error) throw new ApprovalsReadError(fn, mapApprovalsError(result.error), result.error.code ?? null);
  const data = result.data as { items?: unknown } | null;
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw new ApprovalsReadError(fn, null, null);
  return data;
}
