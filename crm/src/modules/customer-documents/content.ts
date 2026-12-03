import { z } from 'zod';
import { forbiddenKeyPaths } from '@/modules/documents/guard';
import { scanStrings, type SafetyHit } from '@/modules/documents/safety';
import { BILL_SERVICE_CODES, DOCUMENT_CODES, DOCUMENT_KINDS, DOCUMENT_TITLES, type BillServiceCode, type DocumentKind } from './contracts';

/**
 * Frozen content of a customer document (contract 6.4, schema cdoc-1; billing
 * plan 1.3 / 1.6, schema cdoc-2) and the pure helpers around it: number
 * format, titles, rupee words and the pre-print checks (forbidden key names
 * and the content-safety scan). Pure.
 *
 * The database builds the content (authz.cdoc_build, authz.cdoc_build_group)
 * and freezes it at release; these schemas are the read side (every key
 * listed). No "not a tax invoice" line (owner answer Q1, confirmed 3 Dec).
 *
 * cdoc-1: Advance Invoices and Deal-level Invoices / Credit Notes.
 * cdoc-2 (billing, 20261215000310): the Invoice of one bill group. No paid,
 * balance or plan (once per Deal, plan 1.6); never a cost or difference
 * (staff-only, kept out of every customer document).
 */

const paise = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const text = (max: number) => z.string().min(1).max(max);
/** cdoc-1 numbers: <prefix>-ADV|INV|CN-<n>. */
const CDOC1_NUMBER = /^.{1,40}-(ADV|INV|CN)-[0-9]{1,4}$/;
/** cdoc-2 numbers: <prefix>-<SVC>-INV|CN-<n>. */
const BILL_NUMBER = /^.{1,40}-(PKG|FLT|HTL|VIS|PPT|TRF|ACT)-(INV|CN)-[0-9]{1,4}$/;
/** Every customer document number (database check customer_documents_number_check, 20261215000300). */
export const DOCUMENT_NUMBER_PATTERN = /^.{1,40}-(ADV|((PKG|FLT|HTL|VIS|PPT|TRF|ACT)-)?(INV|CN))-[0-9]{1,4}$/;

export const ContentLineSchema = z.object({ label: text(200), amountPaise: paise }).strict();

export const Cdoc1ContentSchema = z
  .object({
    schema: z.literal('cdoc-1'),
    kind: z.enum(DOCUMENT_KINDS),
    title: z.enum(['Advance Invoice', 'Invoice', 'Credit Note']),
    number: z.string().regex(CDOC1_NUMBER).nullable(),
    issueDate: isoDate.nullable(),
    company: z
      .object({
        legalName: text(200),
        registeredAddress: text(300),
        pan: z.string().regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/),
        gstin: text(40),
        gstinState: text(60).nullable(),
      })
      .strict(),
    branch: z.object({ code: text(16).nullable(), name: text(120).nullable() }).strict(),
    customer: z
      .object({
        billingName: text(200),
        addressLine1: text(200),
        addressLine2: text(200).nullable(),
        city: text(120),
        stateCode: z.string().regex(/^[0-9]{2}$/),
        postalCode: z.string().regex(/^[1-9][0-9]{5}$/),
        gstin: z.string().nullable(),
      })
      .strict()
      .nullable(),
    deal: z.object({ reference: text(80), dealNumber: z.string().regex(/^[1-9][0-9]{0,18}$/).nullable() }).strict(),
    trip: z
      .object({
        destination: text(200).nullable(),
        startDate: isoDate.nullable(),
        endDate: isoDate.nullable(),
        travellerCount: z.number().int().min(0).max(1000).nullable(),
      })
      .strict(),
    lines: z.array(ContentLineSchema).min(1).max(50),
    totalPaise: paise,
    paidPaise: paise,
    balancePaise: paise.optional(),
    plan: z.array(z.object({ label: text(60), dueDate: isoDate, amountPaise: paise }).strict()).min(1).max(12).optional(),
    payment: z.object({ reference: text(40), receivedOn: isoDate, mode: z.enum(['bank_transfer', 'upi', 'cash', 'cheque']) }).strict().nullable(),
    credits: z.object({ number: text(60), title: text(40) }).strict().nullable(),
    gstInvoiceNumber: text(40).nullable(),
    replaces: z.object({ number: text(60) }).strict().nullable(),
  })
  .strict();
export type Cdoc1Content = z.infer<typeof Cdoc1ContentSchema>;

/** Bill service codes: the one list lives in contracts.ts (billing build contract D12); re-exported here. */
export { BILL_SERVICE_CODES, type BillServiceCode };

/** One bill line: priced (package line) or unpriced (the total prints once). */
export const BillLineSchema = z.object({ label: text(200), detail: text(300).nullable(), amountPaise: paise.nullable() }).strict();

export const BillContentSchema = z
  .object({
    schema: z.literal('cdoc-2'),
    kind: z.enum(['invoice', 'credit_note']),
    title: z.enum(['Invoice', 'Credit Note']),
    number: z.string().regex(BILL_NUMBER).nullable(),
    issueDate: isoDate.nullable(),
    company: Cdoc1ContentSchema.shape.company,
    branch: Cdoc1ContentSchema.shape.branch,
    customer: Cdoc1ContentSchema.shape.customer,
    deal: Cdoc1ContentSchema.shape.deal,
    trip: Cdoc1ContentSchema.shape.trip,
    bill: z.object({ code: z.enum(BILL_SERVICE_CODES), groupNo: z.number().int().min(1).max(999), forText: text(60) }).strict(),
    lines: z.array(BillLineSchema).min(1).max(50),
    totalPaise: paise,
    credits: Cdoc1ContentSchema.shape.credits,
    gstInvoiceNumber: text(40).nullable(),
    replaces: Cdoc1ContentSchema.shape.replaces,
  })
  .strict();
export type BillContent = z.infer<typeof BillContentSchema>;

/** Any frozen customer document content (cdoc-1 or cdoc-2). */
export const CustomerDocumentContentSchema = z.discriminatedUnion('schema', [Cdoc1ContentSchema, BillContentSchema]);
export type CustomerDocumentContent = z.infer<typeof CustomerDocumentContentSchema>;

export function documentTitle(kind: DocumentKind): string {
  return DOCUMENT_TITLES[kind];
}

/**
 * "<prefix>-<CODE>-<seq>" (contract 6.3), e.g. 10101-INV-1; with a bill
 * service code (billing plan 1.3) "<prefix>-<SVC>-<CODE>-<seq>", e.g.
 * 10101-FLT-INV-2. Prefix = Bitrix Deal id, else the CRM Deal reference.
 * Advance Invoices never carry a service code.
 */
export function formatNumber(prefix: string, kind: DocumentKind, seq: number, svc?: BillServiceCode): string {
  if (!Number.isInteger(seq) || seq < 1 || seq > 9999) throw new RangeError('seq');
  const p = prefix.trim();
  if (p.length < 1 || p.length > 40) throw new RangeError('prefix');
  if (svc === undefined) return `${p}-${DOCUMENT_CODES[kind]}-${seq}`;
  if (kind === 'advance_invoice' || !(BILL_SERVICE_CODES as readonly string[]).includes(svc)) throw new RangeError('svc');
  return `${p}-${svc}-${DOCUMENT_CODES[kind]}-${seq}`;
}

/** The kind of a document number (any service code), or null when it is not one. */
export function numberKind(value: string): DocumentKind | null {
  const m = DOCUMENT_NUMBER_PATTERN.exec(value);
  if (!m) return null;
  const code = m[1] === 'ADV' ? 'ADV' : m[4];
  return (Object.keys(DOCUMENT_CODES) as DocumentKind[]).find((k) => DOCUMENT_CODES[k] === code) ?? null;
}

/** The bill service code of a document number (10101-FLT-INV-2 -> FLT), or null (Deal-level or not a number). */
export function numberServiceCode(value: string): BillServiceCode | null {
  const m = BILL_NUMBER.exec(value);
  return m ? (m[1] as BillServiceCode) : null;
}

/** Whole paise -> "₹25,000.00" (Indian grouping, always two decimals). Exact; no floats. */
export function formatRupees(value: string): string {
  if (!/^(0|[1-9][0-9]{0,17})$/.test(value)) throw new RangeError('paise');
  const p = BigInt(value);
  const rupees = (p / 100n).toString();
  const decimals = (p % 100n).toString().padStart(2, '0');
  const last3 = rupees.slice(-3);
  const rest = rupees.slice(0, -3);
  const grouped = rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${last3}` : last3;
  return `₹${grouped}.${decimals}`;
}

export const PAYMENT_MODE_WORDS: Readonly<Record<'bank_transfer' | 'upi' | 'cash' | 'cheque', string>> = Object.freeze({
  bank_transfer: 'Bank transfer',
  upi: 'UPI',
  cash: 'Cash',
  cheque: 'Cheque',
});

/** The Deal line printed on the document: the Bitrix Deal id when known ("Deal ID 10101"), else the CRM reference. */
export function dealLine(content: Pick<CustomerDocumentContent, 'deal'>): { label: 'Deal ID' | 'Deal reference'; value: string } {
  return content.deal.dealNumber ? { label: 'Deal ID', value: content.deal.dealNumber } : { label: 'Deal reference', value: content.deal.reference };
}

/** What prints: the content without the CRM reference when the Bitrix Deal id is printed instead. */
export function printedContent(content: CustomerDocumentContent): Record<string, unknown> {
  if (!content.deal.dealNumber) return content;
  return { ...content, deal: { dealNumber: content.deal.dealNumber } };
}

export type ContentCheck =
  | { ok: true; content: CustomerDocumentContent }
  | { ok: false; code: 'input_invalid'; issue: string }
  | { ok: false; code: 'forbidden_field'; paths: string[] }
  | { ok: false; code: 'content_safety'; hits: SafetyHit[] };

/**
 * The checks before a preview or a PDF (contract 6.4): the cdoc-1 or cdoc-2 shape,
 * no forbidden key names at any depth, and the content-safety scan on every
 * printed string. Hits report list phrases and paths only.
 */
export function checkContent(value: unknown): ContentCheck {
  if (value && typeof value === 'object') {
    const paths = forbiddenKeyPaths(value);
    if (paths.length) return { ok: false, code: 'forbidden_field', paths };
  }
  const parsed = CustomerDocumentContentSchema.safeParse(value);
  if (!parsed.success) return { ok: false, code: 'input_invalid', issue: parsed.error.issues[0]?.path.join('.') || 'content' };
  const hits = scanStrings(printedContent(parsed.data));
  if (hits.length) return { ok: false, code: 'content_safety', hits };
  return { ok: true, content: parsed.data };
}

/** The PDF / print title ("Invoice 10101-INV-1"; a draft has no number yet). */
export function contentTitle(content: Pick<CustomerDocumentContent, 'title' | 'number'>): string {
  return content.number ? `${content.title} ${content.number}` : `${content.title} (draft)`;
}
