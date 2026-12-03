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
 */

const SESSION_STATES = new Set(['PGRST301', 'PGRST302', 'PGRST303', '401']);

export type ApprovalsReadErrorCode = 'not_authorized' | 'session';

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
  return null;
}

const paise = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);
const timestamp = z.string().min(1).refine((v) => !Number.isNaN(Date.parse(v)));
const nullableText = z.string().nullable();
const count = z.number().int().nonnegative();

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

export const KeptApprovalsSchema = z
  .object({
    costsAboveBudget: z.array(CostAboveBudgetSchema),
    flightFares: z.array(FlightFareSchema),
    counts: z.object({ costs: count, fares: count, cancellations: count, changes: count, total: count }),
  })
  .refine((r) => r.counts.total === r.counts.costs + r.counts.fares + r.counts.cancellations + r.counts.changes, {
    path: ['counts', 'total'],
    message: 'total is not the sum of the counts',
  });
export type KeptApprovalsRecord = z.output<typeof KeptApprovalsSchema>;

/** manager_approvals_kept(): the cost and fare rows and the four counts. */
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
