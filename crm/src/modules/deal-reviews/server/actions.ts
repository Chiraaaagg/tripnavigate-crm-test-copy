'use server';

import { revalidatePath } from 'next/cache';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { requireStaff } from '@/modules/identity/server/session';
import { dealGoogleReviewMark, dealGoogleReviewUndo, GoogleReviewCommandError } from '../commands';
import { GOOGLE_REVIEW_TEXT, googleReviewRefusalText, type GoogleReviewActionResult } from '../contracts';
import { parseGoogleReviewMarkForm, parseGoogleReviewUndoForm } from '../forms';

/**
 * Google review commands (contract 4.7), one useActionState action each:
 * requireStaff() first; parse the form (never the actor, entity, branch or
 * status); run the command under the staff member's own session (no
 * privileged client); revalidate the Deal page. Database messages never reach
 * the browser and nothing here logs a value or the link.
 */

type Prev = GoogleReviewActionResult | null;

function refused(error: unknown): GoogleReviewActionResult {
  if (error instanceof GoogleReviewCommandError) {
    // A session that ended reads as a plain failure here; the page's own gate sends the person to sign in.
    const code = error.code === 'session' ? 'failed' : error.code;
    const hint = error.hint ?? undefined;
    const fields: Array<'receivedOn' | 'reviewUrl'> | undefined = code === 'invalid_input' && (hint === 'receivedOn' || hint === 'reviewUrl') ? [hint] : undefined;
    return { ok: false, code, ...(hint ? { hint } : {}), ...(fields ? { fields } : {}), message: googleReviewRefusalText(code, hint) };
  }
  return { ok: false, code: 'failed', message: googleReviewRefusalText('failed') };
}

export async function markGoogleReviewAction(_prev: Prev, formData: FormData): Promise<GoogleReviewActionResult> {
  const staff = await requireStaff();
  const input = parseGoogleReviewMarkForm(formData);
  if (!input.ok) return { ok: false, code: 'invalid_input', fields: input.fields, message: googleReviewRefusalText('invalid_input') };
  try {
    await dealGoogleReviewMark(asRpcClient(staff.supabase), input);
  } catch (error) {
    return refused(error);
  }
  revalidatePath(`/app/deals/${input.dealId}`);
  return { ok: true, message: GOOGLE_REVIEW_TEXT.marked };
}

export async function undoGoogleReviewAction(_prev: Prev, formData: FormData): Promise<GoogleReviewActionResult> {
  const staff = await requireStaff();
  const input = parseGoogleReviewUndoForm(formData);
  if (!input.ok) return { ok: false, code: 'invalid_input', message: googleReviewRefusalText('invalid_input') };
  try {
    await dealGoogleReviewUndo(asRpcClient(staff.supabase), input);
  } catch (error) {
    return refused(error);
  }
  revalidatePath(`/app/deals/${input.dealId}`);
  return { ok: true, message: GOOGLE_REVIEW_TEXT.undone };
}
