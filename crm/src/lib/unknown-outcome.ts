/*
 * "We do not know whether this was saved" is not a refusal: the change may be
 * stored. A screen must then never say "Not saved", "Nothing was saved" or
 * "Not changed" beside it (a person would do the same thing twice). Every
 * result line and refusal summary asks these helpers which words it may use.
 */

/** Title of a refusal summary when the outcome is unknown (the message below says what to do). */
export const UNKNOWN_OUTCOME_TITLE = 'Result not known';
/** Word for a card, a step or a footer that saves by itself. */
export const UNKNOWN_SAVE_WORD = 'Save not confirmed';

/** For a catch-all that cannot tell whether the change was stored (a lost answer, an unmapped error). */
export const UNKNOWN_RESULT_TEXT = 'Result not known. Reload to check before you try again.';

/** Result codes that always mean an unknown outcome. */
const UNKNOWN_CODES: ReadonlySet<string> = new Set(['unexpected', 'unknown']);

/**
 * How the unknown-outcome messages start. Some actions answer with another
 * code (upload_failed) or with no code, so the message decides there too.
 * tests/unit/unknown-outcome.test.ts checks every such message in the source.
 */
const UNKNOWN_START = /^(Save not confirmed|Upload not confirmed|Result not known|We could not confirm|We could not check the upload|Could not check what was saved|Something went wrong\. Reload the page to see what was saved)/;

/** True when a text says that the outcome is unknown. */
export function isUnknownOutcomeText(text: string | null | undefined): boolean {
  return UNKNOWN_START.test(text ?? '');
}

/** True when a reply does not say whether the change was stored. Nothing sent while offline is known: not saved. */
export function isUnknownOutcome(result: object | null | undefined): boolean {
  if (!result) return false;
  const r = result as { ok?: unknown; code?: unknown; message?: unknown; offline?: unknown };
  if (r.ok === true || r.offline === true) return false;
  return (typeof r.code === 'string' && UNKNOWN_CODES.has(r.code)) || (typeof r.message === 'string' && isUnknownOutcomeText(r.message));
}

/** The bold words before a refusal ("Not saved: "); empty when the outcome is unknown, so the message stands alone. */
export function refusalPrefix(result: object | null | undefined, words = 'Not saved'): string {
  return isUnknownOutcome(result) ? '' : `${words}: `;
}

/** The title of a refusal summary ("Nothing was saved"), or a neutral one when the outcome is unknown. */
export function refusalTitle(result: object | null | undefined, title: string): string {
  return isUnknownOutcome(result) ? UNKNOWN_OUTCOME_TITLE : title;
}
