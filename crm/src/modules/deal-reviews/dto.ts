import { z } from 'zod';
import type { GoogleReviewDTO } from './contracts';

/**
 * Database reply shapes of the Google review read and commands (contract 3.5).
 * Unknown keys are dropped (allowlist); a link that does not start with
 * https:// is dropped to null so the view never renders another scheme.
 */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const GoogleReviewDbSchema = z.object({
  dealId: z.string().uuid(),
  status: z.enum(['received', 'not_received']),
  receivedOn: isoDate.nullable(),
  reviewUrl: z.string().nullable(),
  markedByName: z.string().nullable(),
  markedAt: z.string().nullable(),
  canMark: z.boolean(),
  rowVersion: z.number().int().min(0),
});
export type GoogleReviewDb = z.infer<typeof GoogleReviewDbSchema>;

export const GoogleReviewResultSchema = z.object({
  outcome: z.enum(['created', 'updated', 'existing']),
  dealId: z.string().uuid(),
  status: z.enum(['received', 'not_received']),
  rowVersion: z.number().int().min(0),
});
export type GoogleReviewResult = z.infer<typeof GoogleReviewResultSchema>;

/** Only https:// links survive (any case of the scheme is refused: the database stores what it checked). */
export function safeReviewUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string' || !url.startsWith('https://') || /\s/.test(url)) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

export function toGoogleReviewDTO(row: GoogleReviewDb): GoogleReviewDTO {
  const received = row.status === 'received';
  return {
    dealId: row.dealId,
    status: row.status,
    receivedOn: received ? row.receivedOn : null,
    reviewUrl: received ? safeReviewUrl(row.reviewUrl) : null,
    markedByName: received ? row.markedByName : null,
    markedAt: received ? row.markedAt : null,
    canMark: row.canMark,
    rowVersion: row.rowVersion,
  };
}
