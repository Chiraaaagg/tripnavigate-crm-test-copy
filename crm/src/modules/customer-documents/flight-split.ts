import { z } from 'zod';
import type { RpcClient } from '@/modules/fulfilment/commands';
import { BILL_SERVICE_CODES } from './content';
import { invoke, parse } from './commands';

/**
 * Billing: "Split ticket cost" (build contract 2.1, owner decision D8, 3 Dec
 * 2026). One ticket confirmation of the Flight desk may cover two or more
 * separately billed flights; both flight bills are held
 * (flight_cost_split_needed) until Accounts splits the batch's cost - and, on
 * a flight-only Deal, its customer total - between them.
 *
 * Typed wrappers of public.bill_flight_splits (20261215000360) and
 * public.bill_flight_batch_split_save (20261215000350). Every call runs under
 * the CALLER's client; replies are validated with zod and anything
 * unexpected throws DocumentCommandError with code null (fail closed). Money
 * is whole paise as decimal strings. Staff-only: Accounts edits, the branch
 * Manager reads; the read is null for everyone else.
 */

const paise = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);

/** Form and RPC field names of the save command. */
export const FLIGHT_SPLIT_FIELD = Object.freeze({
  dealId: 'dealId',
  batchId: 'batchId',
  /** JSON array of FlightSplitLineInput (paise strings). */
  lines: 'lines',
  reason: 'reason',
  requestId: 'requestId',
});

/**
 * Frozen wording of the save command (wording to the owner with Q5; nothing is
 * switched On before the owner approves it). wrong_state hints of
 * bill_flight_batch_split_save have their own lines.
 */
export const FLIGHT_SPLIT_TEXT = Object.freeze({
  saved: 'Ticket cost split saved.',
  wrongState: Object.freeze({
    batchId: 'This ticket confirmation no longer covers more than one flight bill. Refresh the page.',
    released: 'A flight bill on this split is already released. Replace that bill first, then change the split.',
  } as Record<string, string>),
});

export const FlightSplitLineInputSchema = z
  .object({
    billGroupId: z.uuid(),
    costPaise: paise,
    /** Required on a flight-only batch, absent otherwise (the database refuses the wrong one). */
    customerTotalPaise: paise.optional(),
  })
  .strict();
export type FlightSplitLineInput = z.infer<typeof FlightSplitLineInputSchema>;
export const FlightSplitLinesSchema = z.array(FlightSplitLineInputSchema).min(2).max(16);

const SplitLineSchema = z.object({ billGroupId: z.uuid(), costPaise: paise, customerTotalPaise: paise.nullable() }).strict();

export const FlightSplitsSchema = z
  .object({
    dealId: z.uuid(),
    canEdit: z.boolean(),
    batches: z.array(
      z
        .object({
          batchId: z.uuid(),
          batchNo: z.number().int().positive(),
          confirmedAt: z.string().min(1),
          costPaise: paise,
          customerTotalPaise: paise.nullable(),
          needsSplit: z.boolean(),
          groups: z.array(
            z
              .object({
                billGroupId: z.uuid(),
                groupNo: z.number().int().positive(),
                svcCode: z.enum(BILL_SERVICE_CODES),
                forText: z.string().min(1).max(60),
                documentId: z.uuid().nullable(),
                documentStatus: z.enum(['draft', 'released']).nullable(),
                sectors: z.array(z.object({ from: z.string().min(1), to: z.string().min(1), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict()),
              })
              .strict(),
          ),
          split: z
            .object({ splitNo: z.number().int().positive(), savedAt: z.string().min(1), lines: z.array(SplitLineSchema) })
            .strict()
            .nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type FlightSplits = z.infer<typeof FlightSplitsSchema>;

export const FlightSplitSaveResultSchema = z
  .object({
    outcome: z.literal('saved'),
    batchId: z.uuid(),
    splitNo: z.number().int().positive(),
    lines: z.array(SplitLineSchema).min(2),
  })
  .strict();
export type FlightSplitSaveResult = z.infer<typeof FlightSplitSaveResultSchema>;

/** The shared ticket batches of a Deal and their splits; null when the caller may not see them. */
export async function readFlightSplits(client: RpcClient, dealId: string): Promise<FlightSplits | null> {
  const fn = 'bill_flight_splits';
  const data = await invoke(client, fn, { p_deal_id: dealId });
  return data === null ? null : parse(fn, FlightSplitsSchema, data);
}

/** Saves (or replaces) the split of one shared ticket batch. Accounts only; refusals as DocumentCommandError. */
export async function saveFlightSplit(
  client: RpcClient,
  batchId: string,
  lines: FlightSplitLineInput[],
  reason: string,
  requestId: string,
): Promise<FlightSplitSaveResult> {
  const fn = 'bill_flight_batch_split_save';
  return parse(fn, FlightSplitSaveResultSchema, await invoke(client, fn, { p_batch_id: batchId, p_lines: lines, p_reason: reason, p_request_id: requestId }));
}
