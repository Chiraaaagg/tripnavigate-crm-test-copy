/*
 * Staff walkthrough guards (plan 5.1, 5.4; review-walkthrough.md P3). Pure
 * checks of the page, no React, so the unit tests import them directly.
 */

/** Addresses of the frozen forms: a tour never starts there (second guard; tours run only on their own list page). */
const FROZEN_FORM_PATH = /^\/app\/(?:deals\/[^/]+\/book(?:\/|$)|purchase\/(?!suppliers(?:\/|$)|rate-contracts(?:\/|$)|payments(?:\/|$)|files(?:\/|$))[^/]+|flight\/[^/]+|visa\/[^/]+)/;

export function isFrozenFormPath(path: string): boolean {
  return FROZEN_FORM_PATH.test(path);
}

/**
 * Another dialog that is open now: a Radix dialog, alert dialog, popover or
 * sheet (role dialog with data-state open; the quick search, the phone Menu
 * sheet, the bell) or a native <dialog open> (confirm boxes). A tour does not
 * start on top of one; it waits until it closes. The same test as the quick
 * search's "/" key (components/ui/quick-search.tsx).
 */
export const OPEN_DIALOG_SELECTOR = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], dialog[open]';

export function anotherDialogOpen(doc: Pick<Document, 'querySelector'> = document): boolean {
  return !!doc.querySelector(OPEN_DIALOG_SELECTOR);
}
