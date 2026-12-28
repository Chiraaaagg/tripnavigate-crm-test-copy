'use client';

import { useActionState, useEffect, useId, useState } from 'react';
import { HandForm } from '@/components/hand-form';
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, fieldDescribedBy } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Status } from '@/components/ui/status';
import { Textarea } from '@/components/ui/textarea';
import { PRETOUR_TEXT, type PretourDetail } from '@/modules/procurement/contracts';
import {
  PRETOUR_FIELD,
  PRETOUR_LIMITS,
  type PretourFormField,
  pretourFieldError,
  pretourMobile,
  pretourName,
  pretourNote,
  pretourVehicle,
} from '@/modules/procurement/pretour-forms';
import { guard, Hidden, ResultLine, Submit, useRequestId, type DecisionAction, type UiResult } from '../accounts/supplier-forms';
import { pretourCardModel } from './pretour-vm';

/*
 * "Reconfirm before travel" (hotel) and "Driver details before travel"
 * (transfer) on the Purchase task's Work tab (issues batch 2, PU2, item 21;
 * contract section 5.4). Shown only when the read returned a check. Client
 * only: both actions arrive as props (the route passes the real server
 * actions, the preview gallery stubs), so this file never imports server
 * code. The holder (or the branch Manager once the holder has left) gets the
 * form; everyone else reads the same card without it. A refusal keeps
 * everything typed (HandForm is never reset); the first wrong field gets the
 * message and the focus. The status is an icon and words, never colour alone.
 */

export interface PretourActions {
  reconfirm: DecisionAction;
  saveDriver: DecisionAction;
}

type Problems = Partial<Record<PretourFormField, string>>;

function refusedField(state: UiResult | null): PretourFormField | null {
  if (!state || state.ok) return null;
  const field = (state as { field?: unknown }).field;
  return typeof field === 'string' && field in PRETOUR_TEXT.fieldErrors ? (field as PretourFormField) : null;
}

export function PretourCard({
  taskId,
  check,
  actions,
  viewerIsHolder = true,
}: {
  taskId: string;
  check: PretourDetail;
  /** null: a read-only view (the gallery, or a viewer the page gives no actions). */
  actions: PretourActions | null;
  /** false when the viewer is not the task's holder (the branch Manager acting for a holder who has left). */
  viewerIsHolder?: boolean;
}) {
  const m = pretourCardModel(check, viewerIsHolder);
  const headingId = useId();
  return (
    <Card>
      <section id={PRETOUR_TEXT.cardId} aria-labelledby={headingId}>
        <CardHeader className="max-sm:flex-col max-sm:items-start">
          <div className="min-w-0">
            <CardTitle id={headingId}>{m.title}</CardTitle>
            <CardDescription>{m.description}</CardDescription>
          </div>
          <Status kind={m.badge.kind} label={m.badge.label} wrap />
        </CardHeader>
        <CardBody className="flex flex-col gap-4">
          {m.upcomingLine ? <p className="m-0 text-sm text-copy">{m.upcomingLine}</p> : null}
          {m.doneLines.length > 0 ? (
            <div className="flex flex-col gap-1">
              {m.doneLines.map((line, i) => (
                <p key={i} className="m-0 whitespace-pre-line text-sm text-copy">
                  {line}
                </p>
              ))}
            </div>
          ) : null}
          {m.driverLines.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm text-copy">
              {m.driverLines.map((line, i) => (
                <li key={i} className="whitespace-pre-line">
                  {line}
                </li>
              ))}
            </ul>
          ) : null}
          {m.showForm && actions ? (
            <>
              {m.managerLine ? <Notice tone="info">{m.managerLine}</Notice> : null}
              {m.otherDateNotice ? <Notice tone="warning">{m.otherDateNotice}</Notice> : null}
              {check.kind === 'hotel_reconfirm' ? (
                <ReconfirmForm taskId={taskId} check={check} action={actions.reconfirm} submitLabel={m.submitLabel} />
              ) : (
                <DriverForm taskId={taskId} check={check} action={actions.saveDriver} submitLabel={m.submitLabel} />
              )}
            </>
          ) : null}
        </CardBody>
      </section>
    </Card>
  );
}

/** The problems to show: what the browser found, else the field the database refused. */
function useShownProblems(state: UiResult | null, problems: Problems, fieldId: (f: PretourFormField) => string): Problems {
  const refused = refusedField(state);
  // Focus the refused field once per reply.
  useEffect(() => {
    if (refused) document.getElementById(fieldId(refused))?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per reply; the field id is stable per form
  }, [state]);
  return refused && state && !state.ok && !problems[refused] ? { ...problems, [refused]: state.message } : problems;
}

function focusFirst(p: Problems, order: readonly PretourFormField[], fieldId: (f: PretourFormField) => string): boolean {
  const first = order.find((k) => p[k]);
  if (!first) return false;
  document.getElementById(fieldId(first))?.focus();
  return true;
}

function ReconfirmForm({ taskId, check, action, submitLabel }: { taskId: string; check: PretourDetail; action: DecisionAction; submitLabel: string }) {
  const T = PRETOUR_TEXT.hotel;
  const base = useId();
  const fieldId = (f: PretourFormField) => `${base}-${f}`;
  const [confirmedWith, setConfirmedWith] = useState('');
  const [note, setNote] = useState('');
  const [problems, setProblems] = useState<Problems>({});
  const [state, run] = useActionState(guard(action), null);
  const requestId = useRequestId(state);
  const shown = useShownProblems(state, problems, fieldId);
  return (
    <HandForm
      action={run}
      noValidate
      aria-label={T.title}
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        const p: Problems = {};
        if (!pretourName(confirmedWith)) p.confirmedWith = pretourFieldError('confirmedWith');
        if (pretourNote(note) === undefined) p.note = pretourFieldError('note');
        setProblems(p);
        if (focusFirst(p, ['confirmedWith', 'note'], fieldId)) e.preventDefault();
      }}
    >
      <ResultLine state={state} />
      <Hidden fields={{ [PRETOUR_FIELD.taskId]: taskId, [PRETOUR_FIELD.rowVersion]: check.rowVersion, [PRETOUR_FIELD.requestId]: requestId }} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field htmlFor={fieldId('confirmedWith')} label={T.confirmedWithLabel} hint={T.confirmedWithHint} error={shown.confirmedWith}>
          <Input
            id={fieldId('confirmedWith')}
            name={PRETOUR_FIELD.confirmedWith}
            maxLength={PRETOUR_LIMITS.nameMax}
            autoComplete="off"
            value={confirmedWith}
            onChange={(e) => setConfirmedWith(e.target.value)}
            invalid={!!shown.confirmedWith}
            aria-required="true"
            aria-describedby={fieldDescribedBy(fieldId('confirmedWith'), { hint: T.confirmedWithHint, error: shown.confirmedWith })}
          />
        </Field>
        <Field htmlFor={fieldId('note')} label={T.noteLabel} hint={T.noteHint} error={shown.note} optional>
          <Textarea
            id={fieldId('note')}
            name={PRETOUR_FIELD.note}
            rows={2}
            maxLength={PRETOUR_LIMITS.noteMax}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            invalid={!!shown.note}
            aria-describedby={fieldDescribedBy(fieldId('note'), { hint: T.noteHint, error: shown.note })}
          />
        </Field>
      </div>
      <div>
        <Submit label={submitLabel} pendingLabel={T.pending} />
      </div>
    </HandForm>
  );
}

function DriverForm({ taskId, check, action, submitLabel }: { taskId: string; check: PretourDetail; action: DecisionAction; submitLabel: string }) {
  const T = PRETOUR_TEXT.driver;
  const base = useId();
  const fieldId = (f: PretourFormField) => `${base}-${f}`;
  // Saved details are shown for correction (also when they were saved for an earlier date).
  const [driverName, setDriverName] = useState(check.driverName ?? '');
  const [driverMobile, setDriverMobile] = useState(check.driverMobile ?? '');
  const [vehicleNumber, setVehicleNumber] = useState(check.vehicleNumber ?? '');
  const [note, setNote] = useState(check.note ?? '');
  const [problems, setProblems] = useState<Problems>({});
  const [state, run] = useActionState(guard(action), null);
  const requestId = useRequestId(state);
  const shown = useShownProblems(state, problems, fieldId);
  return (
    <HandForm
      action={run}
      noValidate
      aria-label={T.title}
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        const p: Problems = {};
        if (!pretourName(driverName)) p.driverName = pretourFieldError('driverName');
        if (!pretourMobile(driverMobile)) p.driverMobile = pretourFieldError('driverMobile');
        if (!pretourVehicle(vehicleNumber)) p.vehicleNumber = pretourFieldError('vehicleNumber');
        if (pretourNote(note) === undefined) p.note = pretourFieldError('note');
        setProblems(p);
        if (focusFirst(p, ['driverName', 'driverMobile', 'vehicleNumber', 'note'], fieldId)) e.preventDefault();
      }}
    >
      <ResultLine state={state} />
      <Hidden fields={{ [PRETOUR_FIELD.taskId]: taskId, [PRETOUR_FIELD.rowVersion]: check.rowVersion, [PRETOUR_FIELD.requestId]: requestId }} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field htmlFor={fieldId('driverName')} label={T.nameLabel} error={shown.driverName}>
          <Input
            id={fieldId('driverName')}
            name={PRETOUR_FIELD.driverName}
            maxLength={PRETOUR_LIMITS.nameMax}
            autoComplete="off"
            value={driverName}
            onChange={(e) => setDriverName(e.target.value)}
            invalid={!!shown.driverName}
            aria-required="true"
            aria-describedby={fieldDescribedBy(fieldId('driverName'), { error: shown.driverName })}
          />
        </Field>
        <Field htmlFor={fieldId('driverMobile')} label={T.mobileLabel} hint={T.mobileHint} error={shown.driverMobile}>
          <Input
            id={fieldId('driverMobile')}
            name={PRETOUR_FIELD.driverMobile}
            type="tel"
            inputMode="tel"
            maxLength={20}
            autoComplete="off"
            value={driverMobile}
            onChange={(e) => setDriverMobile(e.target.value)}
            invalid={!!shown.driverMobile}
            aria-required="true"
            aria-describedby={fieldDescribedBy(fieldId('driverMobile'), { hint: T.mobileHint, error: shown.driverMobile })}
          />
        </Field>
        <Field htmlFor={fieldId('vehicleNumber')} label={T.vehicleLabel} hint={T.vehicleHint} error={shown.vehicleNumber}>
          <Input
            id={fieldId('vehicleNumber')}
            name={PRETOUR_FIELD.vehicleNumber}
            maxLength={40}
            autoComplete="off"
            autoCapitalize="characters"
            value={vehicleNumber}
            onChange={(e) => setVehicleNumber(e.target.value)}
            invalid={!!shown.vehicleNumber}
            aria-required="true"
            aria-describedby={fieldDescribedBy(fieldId('vehicleNumber'), { hint: T.vehicleHint, error: shown.vehicleNumber })}
          />
        </Field>
        <Field htmlFor={fieldId('note')} label={T.noteLabel} error={shown.note} optional>
          <Textarea
            id={fieldId('note')}
            name={PRETOUR_FIELD.note}
            rows={2}
            maxLength={PRETOUR_LIMITS.noteMax}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            invalid={!!shown.note}
            aria-describedby={fieldDescribedBy(fieldId('note'), { error: shown.note })}
          />
        </Field>
      </div>
      <div>
        <Submit label={submitLabel} pendingLabel={T.pending} />
      </div>
    </HandForm>
  );
}
