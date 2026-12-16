'use client';

import { CircleCheck, ExternalLink, Star } from 'lucide-react';
import { type RefObject, useActionState, useEffect, useId, useRef, useState } from 'react';
import { HandForm } from '@/components/hand-form';
import {
  AlertDialog,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { cn, focusRing } from '@/components/ui/cn';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Field, fieldDescribedBy } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { dayText } from '@/lib/format';
import { GOOGLE_REVIEW_FIELD as F, GOOGLE_REVIEW_TEXT as T, GOOGLE_REVIEW_URL_MAX, todayInIndia, type GoogleReviewActionResult, type GoogleReviewDTO } from '@/modules/deal-reviews/contracts';
import { markGoogleReviewAction, undoGoogleReviewAction } from '@/modules/deal-reviews/server/actions';

/*
 * Google review line of the Deal Overview (issues batch 5, item 22; contract
 * 4.7 and 5.6). Three states: not received (with "Mark as received" for the
 * Deal's Sales person and the branch Manager), not received (read only), and
 * received (date, who marked it, the saved link, "Undo" for those who may
 * mark). The link is rendered only as an href after the https:// check in
 * toGoogleReviewDTO, opens in a new tab with noopener, and is never shown as
 * raw text. The dialog keeps typed values after a refusal (HandForm, no form
 * reset). Built on the CRM kit (Dialog, AlertDialog, Field); 21st.dev was
 * searched ("google review badge") and nothing was adopted.
 */

export type GoogleReviewAction = (prev: GoogleReviewActionResult | null, fd: FormData) => Promise<GoogleReviewActionResult>;

const LINK = cn('inline-flex items-center gap-1 rounded-chip font-semibold text-brand-strong underline decoration-1 underline-offset-4 hover:text-brand-deep', focusRing);

function useRequestId(state: GoogleReviewActionResult | null): string {
  const [id, setId] = useState(() => crypto.randomUUID());
  const [seen, setSeen] = useState(state);
  if (state !== seen) {
    setSeen(state);
    if (state?.ok) setId(crypto.randomUUID());
  }
  return id;
}

export function GoogleReviewLine({
  review,
  markAction = markGoogleReviewAction,
  undoAction = undoGoogleReviewAction,
  initialDialog = null,
}: {
  review: GoogleReviewDTO;
  /** Gallery and tests pass stand-ins; the app uses the server actions. */
  markAction?: GoogleReviewAction;
  undoAction?: GoogleReviewAction;
  /** Gallery only: render with a dialog already open. */
  initialDialog?: 'mark' | 'undo' | null;
}) {
  // The action states live here, not in the buttons: the server action's reply and the refreshed Overview arrive
  // together, so the Mark button is already gone (the review is received) when its reply lands. Kept here, the
  // confirmation survives the refresh, for Mark and for Undo alike.
  const [done, setDone] = useState<string | null>(null);
  const [markState, markRun, markPending] = useActionState(markAction, null);
  const [undoState, undoRun, undoPending] = useActionState(undoAction, null);
  const markRequestId = useRequestId(markState);
  const undoRequestId = useRequestId(undoState);
  const [seenMark, setSeenMark] = useState(markState);
  const [seenUndo, setSeenUndo] = useState(undoState);
  if (markState !== seenMark) {
    setSeenMark(markState);
    if (markState?.ok) setDone(markState.message);
  }
  if (undoState !== seenUndo) {
    setSeenUndo(undoState);
    if (undoState?.ok) setDone(undoState.message);
  }
  const received = review.status === 'received';
  return (
    <div className="flex flex-col gap-1.5" data-slot="overview-google-review">
      {received ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <CircleCheck aria-hidden="true" className="size-4 shrink-0 text-status-success" />
          <span className="text-ink">{T.receivedOn(review.receivedOn ? dayText(review.receivedOn) : '')}</span>
          {review.markedByName ? <span className="text-sm text-quiet">· {T.markedBy(review.markedByName)}</span> : null}
        </div>
      ) : (
        <span className="text-copy">{T.notReceived}</span>
      )}
      {(received && review.reviewUrl) || review.canMark ? (
        <div className="flex flex-wrap items-center gap-2">
          {received && review.reviewUrl ? (
            <a href={review.reviewUrl} target="_blank" rel="noopener noreferrer" className={cn('w-fit text-sm', LINK)}>
              {T.openReview}
              <ExternalLink aria-hidden="true" className="size-3.5" />
              <span className="sr-only"> {T.newTab}</span>
            </a>
          ) : null}
          {review.canMark ? (
            received ? (
              <UndoButton review={review} run={{ state: undoState, run: undoRun, pending: undoPending, requestId: undoRequestId }} initialOpen={initialDialog === 'undo'} />
            ) : (
              <MarkButton review={review} run={{ state: markState, run: markRun, pending: markPending, requestId: markRequestId }} initialOpen={initialDialog === 'mark'} />
            )
          ) : null}
        </div>
      ) : null}
      <p role="status" className="m-0 text-sm text-copy">
        {done}
      </p>
    </div>
  );
}

function Refusal({ state, refusalRef }: { state: GoogleReviewActionResult | null; refusalRef: RefObject<HTMLDivElement | null> }) {
  if (!state || state.ok) return null;
  return (
    <div ref={refusalRef} tabIndex={-1} className="outline-none">
      <Notice tone="danger" role="alert" title={state.message} />
    </div>
  );
}

/** One command's action state, owned by GoogleReviewLine so its reply outlives the button. */
interface ReviewRun {
  state: GoogleReviewActionResult | null;
  run: (fd: FormData) => void;
  pending: boolean;
  requestId: string;
}

function MarkButton({
  review,
  run: { state, run, pending, requestId },
  initialOpen,
}: {
  review: GoogleReviewDTO;
  run: ReviewRun;
  initialOpen: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [seen, setSeen] = useState(state);
  const refusalRef = useRef<HTMLDivElement>(null);
  const dateId = useId();
  const urlId = useId();
  const today = todayInIndia();
  if (state !== seen) {
    setSeen(state);
    if (state?.ok) setOpen(false);
  }
  useEffect(() => {
    if (state && !state.ok) refusalRef.current?.focus();
  }, [state]);
  const fields = state && !state.ok ? (state.fields ?? []) : [];
  const dateError = fields.includes('receivedOn') ? T.dateError : undefined;
  const urlError = fields.includes('reviewUrl') ? T.linkError : undefined;
  return (
    <Dialog open={open} onOpenChange={(next) => (pending ? null : setOpen(next))}>
      <DialogTrigger asChild>
        <Button variant="secondary" size="sm" className="h-9">
          <Star aria-hidden="true" />
          {T.mark}
        </Button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{T.dialogTitle}</DialogTitle>
        </DialogHeader>
        <HandForm action={run} noValidate aria-label={T.dialogTitle}>
          <DialogBody className="flex flex-col gap-4">
            <Refusal state={state} refusalRef={refusalRef} />
            <input type="hidden" name={F.dealId} value={review.dealId} />
            <input type="hidden" name={F.expectedRowVersion} value={review.rowVersion} />
            <input type="hidden" name={F.requestId} value={requestId} />
            <Field htmlFor={dateId} label={T.dateLabel} error={dateError}>
              <Input
                id={dateId}
                name={F.receivedOn}
                type="date"
                required
                defaultValue={today}
                max={today}
                min="2020-01-01"
                invalid={Boolean(dateError)}
                aria-invalid={dateError ? true : undefined}
                aria-describedby={fieldDescribedBy(dateId, { error: dateError })}
              />
            </Field>
            <Field htmlFor={urlId} label={T.linkLabel} optional hint={T.linkHint} error={urlError}>
              <Input
                id={urlId}
                name={F.reviewUrl}
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                maxLength={GOOGLE_REVIEW_URL_MAX}
                invalid={Boolean(urlError)}
                aria-invalid={urlError ? true : undefined}
                aria-describedby={fieldDescribedBy(urlId, { hint: T.linkHint, error: urlError })}
              />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" disabled={pending} onClick={() => setOpen(false)}>
              {T.cancel}
            </Button>
            <Button type="submit" variant="primary" loading={pending}>
              {pending ? T.saving : T.mark}
            </Button>
          </DialogFooter>
        </HandForm>
      </DialogContent>
    </Dialog>
  );
}

function UndoButton({
  review,
  run: { state, run, pending, requestId },
  initialOpen,
}: {
  review: GoogleReviewDTO;
  run: ReviewRun;
  initialOpen: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [seen, setSeen] = useState(state);
  const refusalRef = useRef<HTMLDivElement>(null);
  if (state !== seen) {
    setSeen(state);
    if (state?.ok) setOpen(false);
  }
  useEffect(() => {
    if (state && !state.ok) refusalRef.current?.focus();
  }, [state]);
  return (
    <AlertDialog open={open} onOpenChange={(next) => (pending ? null : setOpen(next))}>
      <AlertDialogTrigger asChild>
        <Button variant="ghost" size="sm" className="h-9">
          {T.undo}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{T.undoTitle}</AlertDialogTitle>
          <AlertDialogDescription>{T.undoText}</AlertDialogDescription>
        </AlertDialogHeader>
        <HandForm action={run} noValidate aria-label={T.undoTitle}>
          <AlertDialogBody>
            <Refusal state={state} refusalRef={refusalRef} />
            <input type="hidden" name={F.dealId} value={review.dealId} />
            <input type="hidden" name={F.expectedRowVersion} value={review.rowVersion} />
            <input type="hidden" name={F.requestId} value={requestId} />
          </AlertDialogBody>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="secondary" disabled={pending}>
                {T.keep}
              </Button>
            </AlertDialogCancel>
            <Button type="submit" variant="primary" loading={pending}>
              {pending ? T.saving : T.undoConfirm}
            </Button>
          </AlertDialogFooter>
        </HandForm>
      </AlertDialogContent>
    </AlertDialog>
  );
}
