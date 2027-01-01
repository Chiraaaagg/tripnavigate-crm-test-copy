import 'server-only';
import { refresh } from 'next/cache';
import { headers } from 'next/headers';
import { BOOK_SAVE_REFRESH_MODE } from '../book-refresh';
import { BookingCommandError, type RpcClient } from '../commands';
import { bookingFormGet } from '../b11-commands';
import { type BookingActionResult, type BookingErrorCode, ERROR_TEXT, type SaveConflict, UNKNOWN_OUTCOME_TEXT } from '../contracts';

/**
 * Result helpers for the B1.1 fulfilment actions. Refusals carry frozen
 * ERROR_TEXT wording and, for invalid_input, the form fields named by the
 * database hint (input keys only, mapped to FIELD names; never database
 * text). A failure the database did not explain is rethrown as
 * UNKNOWN_OUTCOME_TEXT because the command may have committed.
 */

export function fail(code: BookingErrorCode | 'session' | 'upload_failed', fields?: string[], message?: string): BookingActionResult<never> {
  return {
    ok: false,
    code,
    message: message ?? ERROR_TEXT[code],
    ...(fields && fields.length > 0 ? { fields: [...new Set(fields)] } : {}),
  };
}

/** Maps database hint keys ("instalments[2]", "start", "segments[1].from") to form field names. */
export function fieldsFromHint(keys: readonly string[], map: Readonly<Record<string, string>> = {}): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const base = key.replace(/\[\d+\].*$/, '').replace(/\..*$/, '');
    out.push(map[key] ?? map[base] ?? base);
  }
  return [...new Set(out)];
}

export function failFrom(error: unknown, hintMap?: Readonly<Record<string, string>>): BookingActionResult<never> {
  if (error instanceof BookingCommandError && error.code) {
    const fields = error.code === 'invalid_input' ? fieldsFromHint(error.hintKeys, hintMap) : undefined;
    return fail(error.code, fields);
  }
  // Server log only, so an unexplained failure can be traced: the command name, SQL state and mapped code
  // (BookingCommandError's message is built from those alone, never from database text or arguments),
  // or just the error class for anything else.
  console.error('[booking] unexplained failure:', error instanceof BookingCommandError ? error.message : error instanceof Error ? error.name : typeof error);
  throw new Error(UNKNOWN_OUTCOME_TEXT);
}

export function isCode(error: unknown, code: BookingErrorCode): boolean {
  return error instanceof BookingCommandError && error.code === code;
}

/**
 * Who saved the draft after the form was opened (booking_form_get version
 * updatedAt / updatedByName). null when the re-read fails or says nothing.
 */
export async function readConflict(rpc: RpcClient, dealId: string): Promise<SaveConflict | null> {
  try {
    const form = await bookingFormGet(rpc, dealId);
    const v = form?.version;
    if (!v?.updatedAt) return null;
    return { savedByName: v.updatedByName, savedAt: v.updatedAt };
  } catch {
    return null;
  }
}

/** failFrom plus the conflict member on version_changed. */
export async function failWithConflict(
  error: unknown,
  rpc: RpcClient,
  dealId: string,
  hintMap?: Readonly<Record<string, string>>,
): Promise<BookingActionResult<never>> {
  const result = failFrom(error, hintMap);
  if (!result.ok && result.code === 'version_changed') {
    const conflict = await readConflict(rpc, dealId);
    if (conflict) return { ...result, conflict };
  }
  return result;
}

/**
 * What a Book now action did, for the re-render after it (booking reliability
 * B1-6). 'draft_save': autosaves, drawer saves, ID-proof attach and remove and
 * fares that were stored. 'draft_refused': the fresh view after a draft save
 * that was refused, or stored only in part. Both follow
 * BOOK_SAVE_REFRESH_MODE; only 'draft_save' leaves the menu counts out.
 * 'status_change': start, submit, revision, discard and the like keep today's
 * revalidatePath calls, because other pages and desks must see them.
 */
export type BookRefreshKind = 'draft_save' | 'draft_refused' | 'status_change';

/**
 * The one re-render after a draft save. 'server': refresh() from next/cache
 * re-renders the page the action was posted from, in the action's own
 * answer (one render, no revalidatePath, so the client router cache and the
 * menu-link prefetches are left alone). 'client': nothing here; the screen
 * calls router.refresh() itself. Never both.
 *
 * With 'keep_menu_counts' it also marks this request as "only a draft was
 * saved", so the staff frame leaves the menu counts out of that re-render
 * (isDraftSaveRender below). Only a save that was stored may say so. After a
 * refusal somebody else may have changed the booking, possibly its status, so
 * the counts are read again: that is what happens when nothing is said.
 */
export function refreshAfterDraftSave(menu: 'read_menu_counts' | 'keep_menu_counts' = 'read_menu_counts'): void {
  if (BOOK_SAVE_REFRESH_MODE !== 'server') return;
  if (menu === 'keep_menu_counts') markDraftSave();
  refresh();
}

/**
 * Requests whose action only saved a draft. The key is the object headers()
 * gives: Next keeps one per request and uses the same request store for the
 * action and for the render in its answer, and every other request has its
 * own. A WeakSet, so nothing outlives the request and nothing about a person
 * is kept. On globalThis because the action and the frame can be in separate
 * server bundles of one process.
 *
 * If Next ever gave the render another object, the mark would not be found
 * and the counts would be read as before: the safe direction.
 */
const DRAFT_SAVES = Symbol.for('tripnavigate.book-now.draft-saves');

function draftSaves(): WeakSet<object> {
  const store = globalThis as typeof globalThis & { [DRAFT_SAVES]?: WeakSet<object> };
  return (store[DRAFT_SAVES] ??= new WeakSet<object>());
}

function markDraftSave(): void {
  try {
    // Not awaited (the callers are not async here): the promise is already settled, so the mark is set before the
    // action answers, and the frame looks only after its own session check.
    headers().then(
      (request) => void draftSaves().add(request),
      () => undefined,
    );
  } catch {
    // Outside a request (a unit test): nothing to mark.
  }
}

/**
 * True while rendering the answer of an action that only saved a booking
 * draft. False on any doubt, and for a form posted without the page's script
 * (no next-action header): that answer is a whole new page, which has no
 * numbers to keep.
 */
export async function isDraftSaveRender(): Promise<boolean> {
  try {
    const request = await headers();
    return draftSaves().has(request) && request.has('next-action');
  } catch {
    return false;
  }
}
