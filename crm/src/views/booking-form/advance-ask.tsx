'use client';

import { useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { formatInr } from '@/modules/fulfilment/booking-form-model';
import { dateText } from '../b11/book-fields';

/*
 * Batch 4 (BN3, contract 3.6 and 4.5): right after the first payment plan of a
 * draft is saved, one question: has the advance (or the one payment) been
 * received? "Yes, tell Accounts" opens the existing "Tell Accounts about a
 * payment" form with the amount of instalment 1 filled in; "Not yet" (also
 * Escape, the close button and a click outside) closes it and nothing else
 * happens. Neither answer changes the plan, the checklist or any stored
 * value, and nothing here says an advance is required or marks anything
 * paid. The question is asked once per draft: a later visit finds a stored
 * plan, and the session mark stops it reappearing in the same visit.
 */

export const ADVANCE_ASK_TEXT = {
  titleAdvance: 'Has this advance been received?',
  titleSingle: 'Has this payment been received?',
  /** {label}: {amount}, due {date}. */
  description: '{label}: {amount}, due {date}.',
  body:
    'If the customer has already paid it, tell Accounts now and attach the proof. It counts as paid only after Accounts checks it. If not, nothing changes: the plan is saved and the booking can still be submitted without an advance.',
  yes: 'Yes, tell Accounts',
  no: 'Not yet',
  /** Shown above the report form after "Yes" (role="status"). */
  prefilled: 'Amount filled in from instalment 1. Check it against what the customer actually paid.',
} as const;

/** sessionStorage key of the "asked once" mark of one draft version. */
export const advanceAskedKey = (versionId: string) => `tn:bf:advance-asked:${versionId}`;

export interface AdvanceAskInput {
  /** Rows of the stored plan when the plan card mounted. Must be 0. */
  storedRowsAtOpen: number;
  /** The autosave state has just changed to saved in this render pass (a transition, not the resting state). */
  justSaved: boolean;
  /** Row 1 has a label, an amount above zero and a due date. */
  firstRowComplete: boolean;
  /** view.claims?.canReport === true. */
  canReport: boolean;
  /** Reported payments of the Deal with status reported or linked. Must be 0. */
  openReports: number;
  /** The form is a change to a confirmed booking. Must be false. */
  changeMode: boolean;
  /** sessionStorage[advanceAskedKey(versionId)] === '1'. */
  askedBefore: boolean;
}

/** Pure: whether to ask now. True only for the one combination of contract 3.6. */
export function shouldAskAdvance(i: AdvanceAskInput): boolean {
  return (
    i.storedRowsAtOpen === 0 &&
    i.justSaved &&
    i.firstRowComplete &&
    i.canReport &&
    i.openReports === 0 &&
    !i.changeMode &&
    !i.askedBefore
  );
}

/** Reads the "asked once" mark; storage blocked counts as not asked. */
export function readAdvanceAsked(versionId: string): boolean {
  try {
    return sessionStorage.getItem(advanceAskedKey(versionId)) === '1';
  } catch {
    return false;
  }
}

/** Sets the "asked once" mark the moment the dialog opens, whatever the answer. */
export function markAdvanceAsked(versionId: string): void {
  try {
    sessionStorage.setItem(advanceAskedKey(versionId), '1');
  } catch {
    // Storage blocked: a stored plan still stops the question on the next visit.
  }
}

type PrefillValue = { amountRupees: string; nonce: number };

/**
 * Tiny store shared by the plan card and the claim card (read with
 * useSyncExternalStore), so booking-form-screen.tsx is not edited. get()
 * returns the same object until set() or clear() changes it.
 */
function createPrefillStore() {
  let value: PrefillValue | null = null;
  let nonce = 0;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((fn) => fn());
  return {
    set(amountRupees: string): void {
      nonce += 1;
      value = { amountRupees, nonce };
      emit();
    },
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    get(): PrefillValue | null {
      return value;
    },
    clear(): void {
      if (value === null) return;
      value = null;
      emit();
    },
  };
}

export const advancePrefill: {
  set(amountRupees: string): void;
  subscribe(fn: () => void): () => void;
  get(): { amountRupees: string; nonce: number } | null;
  clear(): void;
} = createPrefillStore();

/** Server snapshot for useSyncExternalStore: nothing is prefilled on the server. */
export const noAdvancePrefill = (): PrefillValue | null => null;

export function AdvanceAskDialog({
  open,
  single,
  label,
  amountPaise,
  dueDate,
  onYes,
  onNo,
}: {
  open: boolean;
  /** The plan has one instalment ("Has this payment been received?"). */
  single: boolean;
  label: string;
  amountPaise: string;
  dueDate: string;
  onYes: () => void;
  onNo: () => void;
}) {
  const notYet = useRef<HTMLButtonElement | null>(null);
  const answeredYes = useRef(false);
  const description = ADVANCE_ASK_TEXT.description
    .replace('{label}', label)
    .replace('{amount}', formatInr(amountPaise, '₹0'))
    .replace('{date}', dateText(dueDate) ?? dueDate);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Escape, the close button and a click outside count as "Not yet".
        if (!next && !answeredYes.current) onNo();
      }}
    >
      <DialogContent
        data-slot="advance-ask"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          answeredYes.current = false;
          notYet.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          // "Yes" moves focus to the report form; every other close returns to the plan heading.
          if (!answeredYes.current) document.getElementById('plan-heading')?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{single ? ADVANCE_ASK_TEXT.titleSingle : ADVANCE_ASK_TEXT.titleAdvance}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <p className="m-0 text-base text-copy">{ADVANCE_ASK_TEXT.body}</p>
        </DialogBody>
        <DialogFooter>
          <Button ref={notYet} variant="secondary" onClick={() => onNo()}>
            {ADVANCE_ASK_TEXT.no}
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              answeredYes.current = true;
              onYes();
            }}
          >
            {ADVANCE_ASK_TEXT.yes}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
