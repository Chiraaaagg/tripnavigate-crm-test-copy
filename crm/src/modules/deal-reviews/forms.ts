import { z } from 'zod';
import { GOOGLE_REVIEW_EARLIEST, GOOGLE_REVIEW_FIELD as F, GOOGLE_REVIEW_URL_MAX } from './contracts';
import { safeReviewUrl } from './dto';

/**
 * Form parsers of the Google review dialog and undo (contract 4.7). The
 * database checks the same rules again (deal_google_review_mark); these only
 * name the field to highlight before a round trip.
 */

/** Today's date in India (YYYY-MM-DD), as the database's (now() at time zone 'Asia/Kolkata')::date. */
export function todayInIndia(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === value;
}

/** A received-on date: a real YYYY-MM-DD, not before 2020-01-01, not after today in India. */
export function receivedOnOk(value: string, now: Date = new Date()): boolean {
  return isRealDate(value) && value >= GOOGLE_REVIEW_EARLIEST && value <= todayInIndia(now);
}

/** A review link: trimmed, empty means none; else https://, no whitespace, at most 500 characters, a URL. */
export function parseReviewUrl(raw: string | undefined): { ok: true; value: string | null } | { ok: false } {
  const value = (raw ?? '').trim();
  if (value === '') return { ok: true, value: null };
  if ([...value].length > GOOGLE_REVIEW_URL_MAX) return { ok: false };
  const safe = safeReviewUrl(value);
  return safe ? { ok: true, value: safe } : { ok: false };
}

const text = (fd: FormData, name: string): string | undefined => {
  const v = fd.get(name);
  return typeof v === 'string' ? v : undefined;
};

const uuid = z.string().uuid();
/** A whole number written as digits (an empty or missing field is refused, never read as 0). */
const version = z.string().regex(/^\d{1,9}$/).transform(Number);

export type ParsedMark = { dealId: string; expectedRowVersion: number; receivedOn: string; reviewUrl: string | null; requestId: string };
export type ParsedUndo = { dealId: string; expectedRowVersion: number; requestId: string };
export type ParseFailure = { ok: false; fields: Array<'receivedOn' | 'reviewUrl'> };

export function parseGoogleReviewMarkForm(fd: FormData, now: Date = new Date()): ({ ok: true } & ParsedMark) | ParseFailure {
  const dealId = uuid.safeParse(text(fd, F.dealId));
  const expected = version.safeParse(text(fd, F.expectedRowVersion) ?? '');
  const requestId = uuid.safeParse(text(fd, F.requestId));
  const receivedOn = (text(fd, F.receivedOn) ?? '').trim();
  const url = parseReviewUrl(text(fd, F.reviewUrl));
  const fields: Array<'receivedOn' | 'reviewUrl'> = [];
  if (!receivedOnOk(receivedOn, now)) fields.push('receivedOn');
  if (!url.ok) fields.push('reviewUrl');
  if (!dealId.success || !expected.success || !requestId.success || fields.length > 0 || !url.ok) return { ok: false, fields };
  return { ok: true, dealId: dealId.data, expectedRowVersion: expected.data, receivedOn, reviewUrl: url.value, requestId: requestId.data };
}

export function parseGoogleReviewUndoForm(fd: FormData): ({ ok: true } & ParsedUndo) | ParseFailure {
  const dealId = uuid.safeParse(text(fd, F.dealId));
  const expected = version.safeParse(text(fd, F.expectedRowVersion) ?? '');
  const requestId = uuid.safeParse(text(fd, F.requestId));
  if (!dealId.success || !expected.success || !requestId.success) return { ok: false, fields: [] };
  return { ok: true, dealId: dealId.data, expectedRowVersion: expected.data, requestId: requestId.data };
}
