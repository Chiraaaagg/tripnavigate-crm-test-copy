import 'server-only';
import { z } from 'zod';
import { asRpcClient, type RpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { OFFICIAL_RESULTS, PILOT_EXTRA_REASONS, invokeOfficial, parseOfficial } from './official-refs';
import { buildPilotCsv, pilotCsvFileName } from './pilot-csv';

/**
 * Billing S4 (agent D): the Pilot check read and its CSV download (migration
 * 20261215000540), under the staff member's OWN session. The database fences
 * the read (Accounts of the company or the branch Manager; never Purchase,
 * Flight or Visa) and returns null for anyone else. The export writes one
 * audit row per download in the database.
 */

const paise = z.string().regex(/^-?\d{1,18}$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const pct = z.string().regex(/^\d{1,3}(\.\d)?$/).nullable();

const PilotRowSchema = z
  .object({
    documentId: z.uuid(),
    dealId: z.uuid(),
    dealReference: z.string(),
    kind: z.enum(['invoice', 'credit_note']),
    number: z.string().nullable(),
    svcCode: z.string().nullable(),
    forText: z.string().nullable(),
    totalPaise: paise,
    issueDate: isoDate,
    result: z.enum(OFFICIAL_RESULTS),
    officialRefs: z.array(
      z.object({ refId: z.uuid(), invoiceRef: z.string(), invoiceDate: isoDate, officialTotalPaise: paise.nullable() }).strict(),
    ),
    officialTotalPaise: paise.nullable(),
    differencePaise: paise.nullable(),
    reason: z.string().nullable(),
    daysWaiting: z.number().int().nonnegative().nullable(),
  })
  .strict();

const PilotExtraSchema = z
  .object({
    id: z.uuid(),
    invoiceRef: z.string(),
    invoiceDate: isoDate,
    totalPaise: paise,
    reasonCode: z.enum(PILOT_EXTRA_REASONS),
    note: z.string().nullable(),
    rowVersion: z.number().int().positive(),
    createdAt: z.string().min(1),
    createdByName: z.string().nullable(),
  })
  .strict();

export const PilotCheckSchema = z
  .object({
    branchId: z.uuid(),
    branchName: z.string(),
    month: z.string().regex(/^\d{4}-\d{2}$/),
    isPilotBranch: z.boolean(),
    viewer: z.enum(['accounts', 'manager']),
    canEdit: z.boolean(),
    counts: z
      .object({
        total: z.number().int().nonnegative(),
        matched: z.number().int().nonnegative(),
        totalDiffers: z.number().int().nonnegative(),
        notPaired: z.number().int().nonnegative(),
        groupedDifferently: z.number().int().nonnegative(),
        noOfficial: z.number().int().nonnegative(),
        totalNotTyped: z.number().int().nonnegative(),
      })
      .strict(),
    pairedPercent: pct,
    matchedPercent: pct,
    oneToOnePercent: pct,
    rows: z.array(PilotRowSchema),
    truncated: z.boolean(),
    extras: z.array(PilotExtraSchema),
  })
  .strict();
export type PilotCheck = z.infer<typeof PilotCheckSchema>;

export const PILOT_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export async function readPilotCheck(client: RpcClient, branchId: string, month: string): Promise<PilotCheck | null> {
  const fn = 'bill_pilot_check';
  return parseOfficial(fn, PilotCheckSchema.nullable(), await invokeOfficial(client, fn, { p_branch_id: branchId, p_month: month }));
}

export async function exportPilotCheck(client: RpcClient, branchId: string, month: string): Promise<PilotCheck> {
  const fn = 'bill_pilot_check_export';
  return parseOfficial(fn, PilotCheckSchema, await invokeOfficial(client, fn, { p_branch_id: branchId, p_month: month }));
}

/** Page loader: null when the month is malformed or the caller may not read the branch. */
export async function loadPilotCheck(staff: StaffContext, branchId: string, month: string): Promise<PilotCheck | null> {
  if (!PILOT_MONTH.test(month)) return null;
  return readPilotCheck(asRpcClient(staff.supabase), branchId, month);
}

/**
 * CSV download for a route handler (UI agent): the file body and its name.
 * Throws OfficialRefError (not_authorized for anyone who may not read the
 * branch); the route answers 403 / 404 without detail.
 */
export async function pilotCheckCsv(staff: StaffContext, branchId: string, month: string): Promise<{ fileName: string; body: string }> {
  const check = await exportPilotCheck(asRpcClient(staff.supabase), branchId, month);
  return { fileName: pilotCsvFileName(check.branchName, check.month), body: buildPilotCsv(check.rows, check.extras) };
}
