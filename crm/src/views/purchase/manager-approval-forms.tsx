'use client';

import { Check, PanelRight, Undo2 } from 'lucide-react';
import { startTransition, useActionState, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Drawer, DrawerBody, DrawerClose, DrawerContent, DrawerDescription, DrawerFooter, DrawerHeader, DrawerTitle, DrawerTrigger } from '@/components/ui/drawer';
import { Field, fieldDescribedBy } from '@/components/ui/field';
import { Notice } from '@/components/ui/notice';
import { Textarea } from '@/components/ui/textarea';
import { refusalPrefix } from '@/lib/unknown-outcome';
import { guard, useRequestId, type DecisionAction, type UiResult } from '../accounts/supplier-forms';
import { RowDecision, type RowReturn } from '../department/row-decision';

/*
 * Client parts of the Manager's Approvals page (declutter DC5; prototype
 * 80-manager.js `decisionCell`, `openReview`). Every row of the three tables
 * has Approve and Return (the shared RowDecision: Return opens the reason
 * dialog) plus "Details", a side drawer with the facts, a "Note" box and the
 * same two decisions. Both post the row's existing server action with its
 * existing field names; the database decides every row and refuses a
 * person's own request. A refusal keeps what was typed in the Note box.
 */

/** How one row is decided: the existing action, its fields and its words. */
export interface ApprovalDecisionSpec {
  action: DecisionAction;
  /** Hidden fields the action reads today (ids and row versions). */
  fields: Readonly<Record<string, string | number>>;
  /** Field the decision posts under (null: approve only, the action takes no decision field). */
  decisionField: string | null;
  reasonField: string;
  /** Field of the request id (null: the action takes none). */
  requestIdField: string | null;
  /** Absent: the row can only be approved (a cost above budget has no return command). */
  ret?: RowReturn;
  /** Neither decision is possible for this person (own request, another Manager decides). */
  disabledReason?: string | null;
  /** Approve alone is not possible now (a change waiting for supplier charges). */
  approveBlockedReason?: string | null;
  /** Approve asks to confirm first on the row (a change after confirmation binds the version shown). */
  approveConfirm?: { title: string; effect: ReactNode; confirmLabel: string };
  /** The action keeps a note given with an approval (changes after confirmation only). */
  noteOnApprove: boolean;
}

/** What the Details drawer shows. */
export interface ApprovalDetailsSpec {
  /** Drawer title: "Cost above budget · Example Palace Hotel". */
  title: string;
  /** One line under the title: the kind and the amount. */
  description: string;
  /** Facts and any tables (rendered by the server page). */
  body: ReactNode;
  /** What approving does, above the buttons (changes after confirmation). */
  approveEffect?: string | null;
}

/**
 * One row of a group table, as plain data (the page draws the cells):
 * Request · Deal · Amount · Decision. Built per kind by the page
 * (costs, cancellations), flight/manager-fares.tsx (fares) and
 * booking-changes/approvals.tsx (changes).
 */
export interface ApprovalRowInput {
  /** Unique on the page: "cost-<task>-<version>", "fare-<id>", "cancel-<id>", "change-<id>". */
  key: string;
  /** The viewer may decide it: counted against the group's waiting count. */
  decidable: boolean;
  /** Added to every button name ("SYN-JOD-410"). */
  recordName: string;
  request: { title: string; href?: string | null; sub?: string | null; raisedBy: string | null; raisedAt: string | null };
  deal: { reference: string; href?: string | null; sub?: string | null };
  /** paise null: no amount ("—"). lines: short words under the amount ("₹2,400 above budget"). */
  amount: { paise: string | null; lines?: string[] };
  decision: ApprovalDecisionSpec;
  details: ApprovalDetailsSpec;
}

/** Preview gallery only: the drawer open on first load, with typed text and a reply. */
export interface ApprovalDrawerPreview {
  note?: string;
  noteError?: string | null;
  result?: UiResult | null;
}

export const APPROVAL_TEXT = {
  details: 'Details',
  noteLabel: 'Note',
  noteHint: 'Needed to return it, optional to approve. 10 to 500 characters.',
  noteHintReturnOnly: 'Needed to return it (10 to 500 characters).',
  returnError: 'Not returned: say why, in 10 to 500 characters.',
  approveNoteError: 'Not approved: a note is 10 to 500 characters, or leave the box empty.',
  waiting: 'Waiting for you',
  notYours: 'Another Manager decides',
  notYoursTitle: 'Cannot decide',
  cancel: 'Cancel',
  approve: 'Approve',
} as const;

const noteLength = (note: string) => note.trim().length;
const noteOk = (note: string) => noteLength(note) >= 10 && noteLength(note) <= 500;

/** The Decision cell of one row: Approve, Return and Details; the outcome in words once decided. */
export function ApprovalDecisionCell({
  recordName,
  decision,
  details,
  preview,
}: {
  /** The record the buttons are about ("SYN-JOD-410"), added to every button name. */
  recordName: string;
  decision: ApprovalDecisionSpec;
  details: ApprovalDetailsSpec;
  /** Preview gallery only: open the drawer on first load. */
  preview?: ApprovalDrawerPreview;
}) {
  const [open, setOpen] = useState(!!preview);
  const [drawerDone, setDrawerDone] = useState<UiResult | null>(null);
  const [rowDone, setRowDone] = useState(false);
  const doneRef = useRef<HTMLDivElement>(null);
  const { action } = decision;
  // Watch the row's own decision, so Details goes once the row is decided.
  const observed = useMemo<DecisionAction>(
    () => async (prev, formData) => {
      const result = await action(prev, formData);
      if (result.ok) setRowDone(true);
      return result;
    },
    [action],
  );

  useEffect(() => {
    if (drawerDone) doneRef.current?.focus();
  }, [drawerDone]);

  if (drawerDone?.ok) {
    return (
      <div ref={doneRef} tabIndex={-1} className="outline-none">
        <Notice tone="success" role="status">
          <p>
            <strong>Done: </strong>
            {drawerDone.message}
          </p>
        </Notice>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-start gap-1.5" data-slot="approval-decision">
      <RowDecision
        recordName={recordName}
        action={observed}
        fields={decision.fields}
        approveLabel={APPROVAL_TEXT.approve}
        decisionField={decision.decisionField}
        requestIdField={decision.requestIdField}
        reasonField={decision.reasonField}
        ret={decision.ret}
        disabledReason={decision.disabledReason ?? undefined}
        approveBlockedReason={decision.approveBlockedReason}
        approveConfirm={decision.approveConfirm}
      />
      {rowDone ? null : (
        <Drawer open={open} onOpenChange={setOpen}>
          <DrawerTrigger asChild>
            <Button variant="ghost" size="sm">
              <PanelRight aria-hidden="true" />
              {APPROVAL_TEXT.details}
              <span className="sr-only"> of {recordName}</span>
            </Button>
          </DrawerTrigger>
          <ApprovalDetailsDrawer
            decision={decision}
            details={details}
            preview={preview}
            onDone={(result) => {
              setOpen(false);
              setDrawerDone(result);
            }}
          />
        </Drawer>
      )}
    </div>
  );
}

function ApprovalDetailsDrawer({
  decision,
  details,
  preview,
  onDone,
}: {
  decision: ApprovalDecisionSpec;
  details: ApprovalDetailsSpec;
  preview?: ApprovalDrawerPreview;
  onDone: (result: UiResult) => void;
}) {
  const descId = useId();
  const noteId = useId();
  const noteRef = useRef<HTMLTextAreaElement>(null);
  // Typed text stays after a refusal: the box is never reset by a reply.
  const [note, setNote] = useState(preview?.note ?? '');
  const [noteError, setNoteError] = useState<string | null>(preview?.noteError ?? null);
  const { action } = decision;
  const run = useMemo(() => {
    const guarded = guard(action);
    return async (prev: UiResult | null, formData: FormData): Promise<UiResult> => {
      const result = await guarded(prev, formData);
      if (result.ok) onDone(result);
      return result;
    };
  }, [action, onDone]);
  const [result, dispatch, pending] = useActionState(run, preview?.result ?? null);
  // One request id per decision; a retry after a refusal or a lost reply is the same request.
  const requestId = useRequestId(result);

  const blocked = decision.disabledReason ?? null;
  const canReturn = !blocked && !!decision.ret && !decision.ret.blockedReason;
  const canApprove = !blocked && !decision.approveBlockedReason;
  const hint = decision.noteOnApprove ? APPROVAL_TEXT.noteHint : APPROVAL_TEXT.noteHintReturnOnly;
  const showNote = canReturn || (canApprove && decision.noteOnApprove);
  const refused = result && !result.ok ? result : null;

  function post(kind: 'approve' | 'return') {
    const typed = noteLength(note) > 0;
    if (kind === 'return' && !noteOk(note)) {
      setNoteError(APPROVAL_TEXT.returnError);
      noteRef.current?.focus();
      return;
    }
    if (kind === 'approve' && decision.noteOnApprove && typed && !noteOk(note)) {
      setNoteError(APPROVAL_TEXT.approveNoteError);
      noteRef.current?.focus();
      return;
    }
    setNoteError(null);
    const formData = new FormData();
    for (const [name, value] of Object.entries(decision.fields)) formData.set(name, String(value));
    if (decision.requestIdField) formData.set(decision.requestIdField, requestId);
    if (decision.decisionField) formData.set(decision.decisionField, kind === 'approve' ? 'approve' : (decision.ret?.value ?? 'return'));
    if (kind === 'return' || (decision.noteOnApprove && typed)) formData.set(decision.reasonField, note);
    startTransition(() => dispatch(formData));
  }

  return (
    <DrawerContent aria-describedby={descId} className="w-[min(34rem,calc(100vw-1rem))]">
      <DrawerHeader>
        <DrawerTitle className="m-0 text-lg font-semibold wrap-anywhere text-ink">{details.title}</DrawerTitle>
        <DrawerDescription id={descId} className="m-0 text-sm text-quiet">
          {details.description}
        </DrawerDescription>
      </DrawerHeader>
      <DrawerBody className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={blocked ? 'warning' : 'info'}>{blocked ? APPROVAL_TEXT.notYours : APPROVAL_TEXT.waiting}</StatusBadge>
        </div>
        {refused ? (
          <Notice tone="danger" role="alert">
            <p>
              <strong>{refusalPrefix(refused)}</strong>
              {refused.message}
            </p>
          </Notice>
        ) : null}
        {blocked ? (
          <Notice tone="restricted" title={APPROVAL_TEXT.notYoursTitle}>
            <p>{blocked}</p>
          </Notice>
        ) : null}
        {details.body}
        {!blocked && decision.approveBlockedReason ? (
          <Notice tone="warning">
            <p>{decision.approveBlockedReason}</p>
          </Notice>
        ) : null}
        {showNote ? (
          <Field htmlFor={noteId} label={APPROVAL_TEXT.noteLabel} hint={hint} error={noteError}>
            <Textarea
              ref={noteRef}
              id={noteId}
              name={decision.reasonField}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              invalid={!!noteError}
              aria-describedby={fieldDescribedBy(noteId, { hint, error: noteError })}
              rows={3}
            />
          </Field>
        ) : null}
        {canApprove && details.approveEffect ? <p className="m-0 text-sm text-quiet">{details.approveEffect}</p> : null}
      </DrawerBody>
      <DrawerFooter className="flex-row flex-wrap">
        {canApprove ? (
          <Button variant="primary" loading={pending} onClick={() => post('approve')}>
            <Check aria-hidden="true" />
            {APPROVAL_TEXT.approve}
          </Button>
        ) : null}
        {canReturn && decision.ret ? (
          <Button variant="secondary" loading={pending} onClick={() => post('return')}>
            <Undo2 aria-hidden="true" />
            {decision.ret.confirmLabel}
          </Button>
        ) : null}
        <DrawerClose asChild>
          <Button variant="ghost">{APPROVAL_TEXT.cancel}</Button>
        </DrawerClose>
      </DrawerFooter>
    </DrawerContent>
  );
}
