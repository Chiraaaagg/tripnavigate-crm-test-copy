'use client';

import { Check, Lock, Undo2 } from 'lucide-react';
import { useActionState, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ApprovalRowActions, ApproveSubmit } from '@/components/ui/approval-row-actions';
import { Button } from '@/components/ui/button';
import { ConfirmChange } from '@/components/ui/confirm-change';
import { Notice } from '@/components/ui/notice';
import { guard, type DecisionAction, type UiResult } from '../accounts/supplier-forms';

/*
 * The shared decision row (redesign R3, design plan DM-5 to DM-7; moved here
 * from purchase/manager-approval-forms.tsx at R4 integration because the
 * Manager's Approvals page, the booking-change and fare approvals and the
 * Accounts Money out lists all use it). One decision template for every
 * approval row: "Approve …" and "Return with reason" side by side (the shared
 * ApprovalRowActions); the reason box opens only after "Return with reason"
 * (the shared confirm dialog, 10 to 500 characters, required). Every row
 * posts the page's existing server action with its existing field names and
 * one request id per row. The database decides every row: it refuses a
 * person's own request, routes supplier money above ₹50,000 per Deal and
 * supplier to the branch Manager, and binds a cost approval to the exact
 * version shown.
 */

/** Return settings of one row (absent: the row can only be approved). */
export interface RowReturn {
  /** The confirm button in the dialog, named for where it goes: "Return to Purchase". */
  confirmLabel: string;
  /** Dialog title, a question: "Return SP-2026-000049 to Purchase?" */
  title: string;
  /** One sentence: what happens on return. */
  effect: ReactNode;
  /** Value posted in the decision field (default "return"). */
  value?: string;
  /** Return is not possible now (approve may still be): the reason in one line. */
  blockedReason?: string | null;
  /** The row's return button (default "Return with reason"). Payment approval (issues batch 3, 8.2): "Return". */
  label?: string;
  /** The reason box label (default "Reason for returning"). Payment approval (issues batch 3, 8.2): "Reason for Purchase". */
  reasonLabel?: string;
}

export interface RowDecisionProps {
  /** The record the buttons are about ("SP-2026-000049"), added to every button name. */
  recordName: string;
  /** The page's existing server action (prev, formData) => result. */
  action: DecisionAction;
  /** Hidden fields the action reads today (ids and row versions). */
  fields: Readonly<Record<string, string | number>>;
  approveLabel: string;
  /** Field the pressed decision posts under (null: the action takes no decision field). */
  decisionField?: string | null;
  approveValue?: string;
  /** Field of the request id (null: the action takes none). */
  requestIdField?: string | null;
  reasonField?: string;
  /** What approving does, one short line above the buttons. */
  help?: ReactNode;
  ret?: RowReturn;
  /** Neither decision is possible for this person (own request, another Manager decides). */
  disabledReason?: ReactNode;
  /** Approve alone is not possible now (return still is): the reason in one line. */
  approveBlockedReason?: string | null;
  /**
   * Approve asks to confirm first (shared confirm dialog, no reason box), for
   * approvals that had a confirm step before the redesign. Same fields.
   */
  approveConfirm?: { title: string; effect: ReactNode; confirmLabel: string };
  /** Preview gallery only: a reply already received for Approve. */
  initialApproveResult?: UiResult | null;
  /**
   * Called once with the done message when a decision succeeds. A page whose refresh removes the decided row
   * (Manager · Approvals, Supplier payments) keeps the message in its own live region and moves focus there.
   */
  onDone?: (message: string) => void;
  /** Preview gallery only: the approve confirm dialog open on first load. */
  initialApproveOpen?: boolean;
  /** Preview gallery only: the return dialog open on first load. */
  initialReturnOpen?: boolean;
}

/**
 * R3 review P2-1: once Approve has succeeded, a queued second press keeps that
 * first "Done" and posts nothing (its reply would be a refusal, "already
 * decided", and would replace "Done" with a false "Not saved").
 */
export function keepFirstOk<T extends { ok: boolean }>(run: (prev: T | null, formData: FormData) => Promise<T>) {
  return async (prev: T | null, formData: FormData): Promise<T> => (prev?.ok ? prev : run(prev, formData));
}

const stringFields = (fields: Readonly<Record<string, string | number>>): Record<string, string> =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)]));

/** Approve and Return with reason on one approval row, with the outcome in words. */
export function RowDecision({
  recordName,
  action,
  fields,
  approveLabel,
  decisionField = 'decision',
  approveValue = 'approve',
  requestIdField = 'requestId',
  reasonField = 'reason',
  help,
  ret,
  disabledReason,
  approveBlockedReason,
  approveConfirm,
  initialApproveResult = null,
  initialApproveOpen = false,
  initialReturnOpen = false,
  onDone,
}: RowDecisionProps) {
  const [approveResult, approve] = useActionState(keepFirstOk(guard(action)), approveConfirm ? null : initialApproveResult);
  // One request id per row: a double press or a retry after a lost reply is the same request.
  const [requestId] = useState(() => crypto.randomUUID());
  const [returned, setReturned] = useState<UiResult | null>(null);
  const [confirmed, setConfirmed] = useState<UiResult | null>(null);
  const doneRef = useRef<HTMLDivElement>(null);
  const done = approveResult?.ok ? approveResult : confirmed?.ok ? confirmed : returned?.ok ? returned : null;

  // Once per outcome: a new onDone identity on a parent render does not repeat the focus or the call.
  const reported = useRef<UiResult | null>(null);
  useEffect(() => {
    if (!done || reported.current === done) return;
    reported.current = done;
    doneRef.current?.focus();
    onDone?.(done.message);
  }, [done, onDone]);

  if (done) {
    return (
      <div ref={doneRef} tabIndex={-1} className="outline-none">
        <Notice tone="success" role="status">
          <p>
            <strong>Done: </strong>
            {done.message}
          </p>
        </Notice>
      </div>
    );
  }

  const base = stringFields(fields);
  const withRequest = requestIdField ? { ...base, [requestIdField]: requestId } : base;
  const approveFields = decisionField ? { ...withRequest, [decisionField]: approveValue } : withRequest;
  const returnFields = decisionField ? { ...withRequest, [decisionField]: ret?.value ?? 'return' } : withRequest;
  const runReturn = async (prev: UiResult | null, formData: FormData): Promise<UiResult> => {
    const result = await guard(action)(prev, formData);
    if (result.ok) setReturned(result);
    return result;
  };
  const runApproveConfirmed = async (prev: UiResult | null, formData: FormData): Promise<UiResult> => {
    const result = await guard(action)(prev, formData);
    if (result.ok) setConfirmed(result);
    return result;
  };
  const returnDialog: ReturnDialog | undefined = ret
    ? {
        formAction: runReturn,
        label: ret.label ?? 'Return with reason',
        title: ret.title,
        effect: ret.effect,
        confirmLabel: ret.confirmLabel,
        reasonName: reasonField,
        reasonLabel: ret.reasonLabel ?? RETURN_REASON_LABEL,
        hiddenFields: returnFields,
      }
    : undefined;
  const approveDialog: ApproveDialog | undefined = approveConfirm
    ? { ...approveConfirm, formAction: runApproveConfirmed, initialOpen: initialApproveOpen || !!initialApproveResult, initialResult: initialApproveResult }
    : undefined;
  const refused = approveResult && !approveResult.ok ? approveResult : null;
  // Which decisions are open to this person now.
  const returnOpen = !!returnDialog && !ret?.blockedReason;
  const bothBlocked = disabledReason ?? (approveBlockedReason && !returnOpen ? approveBlockedReason : null);
  const partial = !bothBlocked && (!!approveDialog || (!!approveBlockedReason && returnOpen) || (initialReturnOpen && returnOpen));

  return (
    <div className="flex flex-col gap-2" data-slot="row-decision">
      {help && !bothBlocked ? (
        <p className="m-0 text-sm text-quiet">
          {help}
        </p>
      ) : null}
      {refused ? (
        <Notice tone="danger" role="alert">
          <p>
            <strong>Not saved: </strong>
            {refused.message}
          </p>
        </Notice>
      ) : null}
      {/* A flex row, so the shared actions sit at the start of the card under the facts. */}
      <div className="flex">
        {partial ? (
          <PartialActions
            recordName={recordName}
            approveLabel={approveLabel}
            approveBlockedReason={approveBlockedReason ?? null}
            approveFormAction={approve}
            approveFields={approveFields}
            approveDialog={approveDialog}
            ret={returnOpen ? returnDialog : undefined}
            initialReturnOpen={initialReturnOpen}
          />
        ) : (
          <ApprovalRowActions
            recordName={recordName}
            approve={{ formAction: approve, label: approveLabel, hiddenFields: approveFields }}
            returnChange={returnOpen && returnDialog ? returnDialog : undefined}
            disabledReason={bothBlocked ?? undefined}
          />
        )}
      </div>
      {!bothBlocked && ret?.blockedReason ? <p className="m-0 text-sm text-quiet">{ret.blockedReason}</p> : null}
    </div>
  );
}

/** Label of the reason box in every return dialog on the Approvals page (DM-6). */
const RETURN_REASON_LABEL = 'Reason for returning';

interface ApproveDialog {
  title: string;
  effect: ReactNode;
  confirmLabel: string;
  formAction: (prev: UiResult | null, formData: FormData) => Promise<UiResult>;
  initialOpen: boolean;
  initialResult: UiResult | null;
}

interface ReturnDialog {
  formAction: (prev: UiResult | null, formData: FormData) => Promise<UiResult>;
  label: string;
  title: string;
  effect: ReactNode;
  confirmLabel: string;
  reasonName: string;
  reasonLabel: string;
  hiddenFields: Readonly<Record<string, string>>;
}

/**
 * The cases the shared part does not cover: Approve that confirms first (an
 * approval that had a confirm step before), Approve blocked while Return is
 * still possible (a booked removal waiting for supplier charges), and the
 * preview gallery's open dialogs. Same buttons, words and fields; every
 * dialog is the shared ConfirmChange.
 */
function PartialActions({
  recordName,
  approveLabel,
  approveBlockedReason,
  approveFormAction,
  approveFields,
  approveDialog,
  ret,
  initialReturnOpen,
}: {
  recordName: string;
  approveLabel: string;
  approveBlockedReason: string | null;
  approveFormAction: (formData: FormData) => void;
  approveFields: Readonly<Record<string, string>>;
  approveDialog?: ApproveDialog;
  ret?: ReturnDialog;
  initialReturnOpen: boolean;
}) {
  const blockedId = useId();
  const forRecord = <span className="sr-only"> {recordName}</span>;
  return (
    <div className="flex flex-wrap items-start gap-2 font-sans" data-slot="approval-actions">
      {approveBlockedReason ? (
        // Focusable but inert (R3 review P3-6): aria-disabled, no handler and no form, so it cannot post.
        <Button size="sm" aria-disabled="true" aria-describedby={blockedId}>
          <Check aria-hidden="true" />
          {approveLabel}
          {forRecord}
        </Button>
      ) : approveDialog ? (
        <ConfirmChange
          title={approveDialog.title}
          effect={approveDialog.effect}
          confirmLabel={approveDialog.confirmLabel}
          reason="none"
          formAction={approveDialog.formAction}
          hiddenFields={approveFields}
          initialOpen={approveDialog.initialOpen}
          initialResult={approveDialog.initialResult}
          trigger={{
            variant: 'primary',
            size: 'sm',
            label: (
              <>
                <Check aria-hidden="true" />
                {approveLabel}
                {forRecord}
              </>
            ),
          }}
        />
      ) : (
        <form action={approveFormAction}>
          {Object.entries(approveFields).map(([name, value]) => (
            <input key={name} type="hidden" name={name} value={value} />
          ))}
          <ApproveSubmit label={approveLabel} forRecord={forRecord} />
        </form>
      )}
      {ret ? (
        <ConfirmChange
          title={ret.title}
          effect={ret.effect}
          confirmLabel={ret.confirmLabel}
          tone="danger"
          reason="required"
          reasonName={ret.reasonName}
          reasonLabel={ret.reasonLabel}
          formAction={ret.formAction}
          hiddenFields={ret.hiddenFields}
          initialOpen={initialReturnOpen}
          trigger={{
            variant: 'ghost',
            size: 'sm',
            label: (
              <>
                <Undo2 aria-hidden="true" />
                {ret.label}
                {forRecord}
              </>
            ),
          }}
        />
      ) : null}
      {approveBlockedReason ? (
        <p id={blockedId} className="m-0 flex basis-full items-start gap-1.5 text-sm text-quiet">
          <Lock aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>{approveBlockedReason}</span>
        </p>
      ) : null}
    </div>
  );
}
