import { z } from 'zod';
import type { RpcClient, RpcError } from '@/modules/fulfilment/commands';
import { CONFLICT_STATES, stateMatches } from '@/lib/sqlstate';

/**
 * Billing S4: typed wrappers of the official invoice number commands
 * and read (migrations 20261221000710 and 20261221000720), and of the pilot
 * list "Official invoices without a CRM bill" (20261221000730).
 *
 * Every call runs under the CALLER's client (the staff member's own session).
 * Replies are validated with zod; anything unexpected throws
 * OfficialRefError with code null (fail closed). Errors map by SQLSTATE plus
 * the exact message token; database messages never reach the browser. Nothing
 * here logs numbers, amounts, reasons or names.
 *
 * The lead may move the types and texts below into contracts.ts when the
 * billing contract is frozen; the names are kept stable for that move.
 */

// ---------------------------------------------------------------------------
// Refusal tokens
// ---------------------------------------------------------------------------

export const OFFICIAL_REF_ERROR_STATES = {
  not_authorized: '42501',
  not_found: 'P0002',
  invalid_input: '22023',
  documents_off: '55000',
  wrong_state: '55000',
  already_recorded: '55000',
  official_invoice_differs: '55000',
  environment_unset: '55000',
  not_configured: '55000',
  official_invoice_on_deal: '23505',
  official_invoice_listed: '23505',
  version_changed: CONFLICT_STATES,
  request_conflict: CONFLICT_STATES,
} as const satisfies Record<string, string | readonly string[]>;

export type OfficialRefErrorCode = keyof typeof OFFICIAL_REF_ERROR_STATES;

export const OFFICIAL_REF_ERROR_TEXT: Record<OfficialRefErrorCode | 'session', string> = {
  session: 'Your session has ended. Sign in again.',
  not_authorized: 'Only Accounts can change official invoice numbers.',
  not_found: 'This bill was not found. Reload the page.',
  invalid_input: 'Check the highlighted field.',
  documents_off: 'Bills are switched off.',
  wrong_state: 'This bill cannot take an official invoice number now. Reload the page.',
  already_recorded: 'This is already saved on the bill.',
  official_invoice_differs: 'This official invoice is already saved with another date or total. Use the saved figures, or withdraw the old link first.',
  environment_unset: 'This system is not set up yet. Ask the Super Admin.',
  not_configured: 'This system is not set up yet. Ask the Super Admin.',
  official_invoice_on_deal: 'This official invoice number is already on another Deal.',
  official_invoice_listed: 'This official invoice number is already in the list of invoices without a CRM bill.',
  version_changed: 'Someone changed this just now. Reload the page and try again.',
  request_conflict: 'This request was already used for something else. Reload the page and try again.',
};

/** Field texts for invalid_input (the database puts the refused field in the hint). */
export const OFFICIAL_REF_FIELD_TEXT: Record<string, string> = {
  invoiceRef: 'Invoice number is wrong. Use letters, digits, spaces, "/", "-" or ".", 40 characters at most.',
  invoiceDate: 'Invoice date is missing or in the future. Type a date up to today.',
  totalPaise: 'Use rupees, 0 or more, with up to 2 decimals.',
  differenceReason: 'The totals differ. Type the reason in 10 to 300 characters.',
  sourceNote: 'Keep the note under 300 characters.',
  reason: 'Type a reason of at least 10 characters.',
  reasonCode: 'Choose a reason.',
  note: 'Type a note of up to 300 characters.',
};

/** Pilot list reasons (prototype 72-billing.js). The words go into the CSV file, so they stay as they are. */
export const PILOT_EXTRA_REASONS = ['other_service', 'deal_not_in_crm', 'before_pilot', 'other'] as const;
export type PilotExtraReason = (typeof PILOT_EXTRA_REASONS)[number];
export const PILOT_EXTRA_REASON_TEXT: Record<PilotExtraReason, string> = {
  other_service: 'Train, bus, insurance or miscellaneous',
  deal_not_in_crm: 'Deal not in the CRM',
  before_pilot: 'Booked before the pilot',
  other: 'Other',
};

export const OFFICIAL_RESULTS = ['matched', 'total_differs', 'not_paired', 'grouped_differently', 'no_official', 'total_not_typed'] as const;
export type OfficialResult = (typeof OFFICIAL_RESULTS)[number];

export class OfficialRefError extends Error {
  override name = 'OfficialRefError';
  constructor(
    readonly command: string,
    readonly code: OfficialRefErrorCode | 'session' | null,
    readonly sqlState: string | null,
    readonly hint: string | null = null,
  ) {
    super(`${command} failed${sqlState ? ` (${sqlState})` : ''}${code ? `: ${code}` : ''}`);
  }
}

const SESSION_STATES = new Set(['PGRST301', 'PGRST302', 'PGRST303', '401']);
const INPUT_STATES = new Set(['22023', '22P02', '22001', '22003', '22007', '22008', '23514', '23502']);

export function mapOfficialRefError(error: RpcError): OfficialRefErrorCode | 'session' | null {
  const state = error.code ?? '';
  const token = (error.message ?? '').trim();
  if (Object.hasOwn(OFFICIAL_REF_ERROR_STATES, token) && stateMatches(OFFICIAL_REF_ERROR_STATES[token as OfficialRefErrorCode], state)) {
    return token as OfficialRefErrorCode;
  }
  if (SESSION_STATES.has(state)) return 'session';
  if (state === '42501') return 'not_authorized';
  if (state === 'P0002') return 'not_found';
  if (INPUT_STATES.has(state)) return 'invalid_input';
  return null;
}

export async function invokeOfficial(client: RpcClient, fn: string, args: Record<string, unknown>): Promise<unknown> {
  let result: { data: unknown; error: RpcError | null };
  try {
    result = await client.rpc(fn, args);
  } catch {
    throw new OfficialRefError(fn, null, null);
  }
  if (result.error) throw new OfficialRefError(fn, mapOfficialRefError(result.error), result.error.code ?? null, result.error.hint ?? null);
  return result.data;
}

export function parseOfficial<T>(fn: string, schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new OfficialRefError(fn, null, null);
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const paise = z.string().regex(/^-?\d{1,18}$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const stamp = z.string().min(1);

export const OfficialRefAddResultSchema = z
  .object({
    outcome: z.literal('created'),
    refId: z.uuid(),
    documentId: z.uuid(),
    tallyInvoiceId: z.uuid(),
    rowVersion: z.number().int().positive(),
    invoiceCreated: z.boolean(),
    comparison: z.enum(['matches', 'differs', 'not_typed']),
    differencePaise: paise.nullable(),
  })
  .strict();
export type OfficialRefAddResult = z.infer<typeof OfficialRefAddResultSchema>;

export const OfficialNoneResultSchema = z
  .object({ outcome: z.literal('created'), refId: z.uuid(), documentId: z.uuid(), rowVersion: z.number().int().positive() })
  .strict();
export type OfficialNoneResult = z.infer<typeof OfficialNoneResultSchema>;

export const OfficialWithdrawResultSchema = z
  .object({
    outcome: z.literal('updated'),
    refId: z.uuid(),
    documentId: z.uuid(),
    status: z.literal('withdrawn'),
    rowVersion: z.number().int().positive(),
    invoiceWithdrawn: z.boolean(),
  })
  .strict();
export type OfficialWithdrawResult = z.infer<typeof OfficialWithdrawResultSchema>;

const LinkSchema = z
  .object({
    refId: z.uuid(),
    tallyInvoiceId: z.uuid(),
    invoiceRef: z.string(),
    invoiceDate: isoDate,
    officialTotalPaise: paise.nullable(),
    sourceNote: z.string().nullable(),
    differenceReason: z.string().nullable(),
    rowVersion: z.number().int().positive(),
    createdAt: stamp,
    createdByName: z.string().nullable(),
  })
  .strict();

export const OfficialStateSchema = z
  .object({
    result: z.enum(OFFICIAL_RESULTS),
    links: z.array(LinkSchema),
    noOfficial: z
      .object({ refId: z.uuid(), reason: z.string(), rowVersion: z.number().int().positive(), createdAt: stamp, createdByName: z.string().nullable() })
      .strict()
      .nullable(),
    officialTotalPaise: paise.nullable(),
    crmTotalPaise: paise,
    differencePaise: paise.nullable(),
    reason: z.string().nullable(),
    daysWaiting: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type OfficialState = z.infer<typeof OfficialStateSchema>;

export const OfficialRefsSchema = z
  .object({
    documentId: z.uuid(),
    dealId: z.uuid(),
    kind: z.enum(['invoice', 'credit_note']),
    status: z.enum(['released', 'replaced', 'cancelled']),
    number: z.string().nullable(),
    totalPaise: paise,
    issueDate: isoDate.nullable(),
    viewer: z.enum(['accounts', 'manager']),
    canEdit: z.boolean(),
    state: OfficialStateSchema,
    history: z.array(
      z
        .object({
          refId: z.uuid(),
          kind: z.enum(['linked', 'no_official']),
          invoiceRef: z.string().nullable(),
          invoiceDate: isoDate.nullable(),
          reason: z.string().nullable(),
          createdAt: stamp,
          createdByName: z.string().nullable(),
          withdrawnAt: stamp.nullable(),
          withdrawnByName: z.string().nullable(),
          withdrawReason: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type OfficialRefs = z.infer<typeof OfficialRefsSchema>;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export const OfficialRefFieldsSchema = z
  .object({
    invoiceRef: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9/ .-]+$/),
    invoiceDate: isoDate,
    totalPaise: z.string().regex(/^\d{1,15}$/).optional(),
    differenceReason: z.string().trim().min(10).max(300).optional(),
    sourceNote: z.string().trim().min(1).max(300).optional(),
  })
  .strict();
export type OfficialRefFields = z.infer<typeof OfficialRefFieldsSchema>;

export const PilotExtraFieldsSchema = z
  .object({
    invoiceRef: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9/ .-]+$/),
    invoiceDate: isoDate,
    totalPaise: z.string().regex(/^\d{1,15}$/),
    reasonCode: z.enum(PILOT_EXTRA_REASONS),
    note: z.string().trim().min(1).max(300).optional(),
  })
  .strict()
  .refine((f) => f.reasonCode !== 'other' || !!f.note, { path: ['note'] });
export type PilotExtraFields = z.infer<typeof PilotExtraFieldsSchema>;

export const PilotExtraAddResultSchema = z
  .object({ outcome: z.literal('created'), id: z.uuid(), rowVersion: z.number().int().positive() })
  .strict();
export type PilotExtraAddResult = z.infer<typeof PilotExtraAddResultSchema>;

export const PilotExtraWithdrawResultSchema = z
  .object({ outcome: z.literal('updated'), id: z.uuid(), status: z.literal('withdrawn'), rowVersion: z.number().int().positive() })
  .strict();
export type PilotExtraWithdrawResult = z.infer<typeof PilotExtraWithdrawResultSchema>;

// ---------------------------------------------------------------------------
// Wrappers
// ---------------------------------------------------------------------------

export async function officialRefAdd(client: RpcClient, documentId: string, fields: OfficialRefFields, requestId: string): Promise<OfficialRefAddResult> {
  const fn = 'bill_official_ref_add';
  return parseOfficial(fn, OfficialRefAddResultSchema,
    await invokeOfficial(client, fn, { p_document_id: documentId, p_fields: fields, p_request_id: requestId }));
}

export async function officialNoneMark(client: RpcClient, documentId: string, reason: string, requestId: string): Promise<OfficialNoneResult> {
  const fn = 'bill_official_none_mark';
  return parseOfficial(fn, OfficialNoneResultSchema,
    await invokeOfficial(client, fn, { p_document_id: documentId, p_reason: reason, p_request_id: requestId }));
}

export async function officialRefWithdraw(client: RpcClient, refId: string, expectedRowVersion: number, reason: string, requestId: string): Promise<OfficialWithdrawResult> {
  const fn = 'bill_official_ref_withdraw';
  return parseOfficial(fn, OfficialWithdrawResultSchema, await invokeOfficial(client, fn, {
    p_ref_id: refId, p_expected_row_version: expectedRowVersion, p_reason: reason, p_request_id: requestId,
  }));
}

/** Null when the caller may not read the bill (the database decides). */
export async function readOfficialRefs(client: RpcClient, documentId: string): Promise<OfficialRefs | null> {
  const fn = 'bill_official_refs';
  return parseOfficial(fn, OfficialRefsSchema.nullable(), await invokeOfficial(client, fn, { p_document_id: documentId }));
}

export async function pilotExtraAdd(client: RpcClient, branchId: string, fields: PilotExtraFields, requestId: string): Promise<PilotExtraAddResult> {
  const fn = 'bill_pilot_extra_add';
  return parseOfficial(fn, PilotExtraAddResultSchema,
    await invokeOfficial(client, fn, { p_branch_id: branchId, p_fields: fields, p_request_id: requestId }));
}

export async function pilotExtraWithdraw(client: RpcClient, id: string, expectedRowVersion: number, reason: string, requestId: string): Promise<PilotExtraWithdrawResult> {
  const fn = 'bill_pilot_extra_withdraw';
  return parseOfficial(fn, PilotExtraWithdrawResultSchema, await invokeOfficial(client, fn, {
    p_id: id, p_expected_row_version: expectedRowVersion, p_reason: reason, p_request_id: requestId,
  }));
}
