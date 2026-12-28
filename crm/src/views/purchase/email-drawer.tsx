'use client';

import { Copy, Mail, MessageCircle, Send } from 'lucide-react';
import Link from 'next/link';
import { useActionState, useId, useState } from 'react';
import { HandForm } from '@/components/hand-form';
import { Button, buttonVariants } from '@/components/ui/button';
import { Drawer, DrawerBody, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle, DrawerTrigger } from '@/components/ui/drawer';
import { Field, fieldDescribedBy } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Textarea } from '@/components/ui/textarea';
import type { PurchaseTaskView } from '@/modules/fulfilment/contracts';
import { PURCHASE_BUILD_TEXT, RATE_REQUEST_FIELD_TEXT, RATE_REQUEST_TEXT, SUPPLIER_EMAIL_BODY_MAX, SUPPLIER_EMAIL_MAX_CC, SUPPLIER_EMAIL_SUBJECT_MAX, type SupplierChoice } from '@/modules/procurement/contracts';
import { guard, Hidden, ResultLine, Submit, useRequestId, type DecisionAction, type UiResult } from '../accounts/supplier-forms';
import { buildMailtoHref, buildSupplierEmailDraft, draftAsText, draftAsWhatsApp } from '@/modules/procurement/email-draft';
import type { SupplierEmailKind } from '@/modules/procurement/contracts';
import { isEmailShaped, splitEmails } from './purchase-vm';
import { SupplierPicker } from './supplier-picker';
import { useWorkFlash } from './work-flash';

/*
 * Supplier e-mail drawer (prototype 1 Nov 2026): To, Cc, Subject, Message,
 * then "Copy draft", "Open in e-mail app" and "Mark as sent". When the
 * server switch supplier_email_sending_enabled is on, the last button is
 * "Send" (the CRM sends through its provider; replies go to the Purchase
 * person). Subjects carry the Deal ID. The draft never contains a selling
 * price: only the stay facts and, for a booking request, the final rate.
 * Typed text stays after a refusal (HandForm is never reset).
 *
 * Issues batch 1, item 13b: a rate request is recorded against a supplier of
 * this service. The drawer starts on the given supplier only when it is in
 * the list, else on the first one (so a single supplier is pre-selected and
 * its e-mail fills "To"). With no supplier it says "Add a supplier first",
 * links to the supplier list and keeps "Mark as sent" / "Send" unusable with
 * the reason; copying the draft still works. A refusal that names a field
 * marks that field.
 *
 * Issues batch 2 (PU2, items 13 and 13b): a sender line says who the e-mail
 * is from and where replies go (the mailbox comes from the server, never
 * typed here); "Copy WhatsApp message" copies the message only (nothing is
 * sent or recorded); the rate request supplier is chosen with the
 * "Supplier" type-ahead over every supplier that is not flight-only, starting
 * on the final rate's supplier, else the first who sells the booked hotel,
 * else the only supplier, else none.
 */

const SUPPLIERS_PATH = '/app/purchase/suppliers';
const NO_IDS: string[] = [];

/**
 * The supplier the drawer starts on: the given one when it can be chosen,
 * else the first listed seller of the booked hotel (PU2), else the only
 * supplier; '' when there is none to start on.
 */
export function initialSupplierId(given: string | null, suppliers: ReadonlyArray<Pick<SupplierChoice, 'supplierId'>>, firstIds: readonly string[] = []): string {
  const known = (id: string | null | undefined): id is string => !!id && suppliers.some((s) => s.supplierId === id);
  if (known(given)) return given;
  const seller = firstIds.find(known);
  if (seller) return seller;
  return suppliers.length === 1 ? suppliers[0]!.supplierId : '';
}

/**
 * Why "Mark as sent" / "Send" can't be used now; null when it can. A booking
 * request's supplier is fixed by its rate. With suppliers to choose from but
 * none chosen yet (PU2), the reason says to choose one.
 */
export function recordBlockedReason(kind: SupplierEmailKind, supplier: SupplierChoice | null, hasChoices = false): string | null {
  if (kind !== 'rate_request' || supplier) return null;
  return hasChoices ? RATE_REQUEST_FIELD_TEXT.supplierId : RATE_REQUEST_TEXT.recordBlocked;
}

/** PU2 (item 13): the sender line for the switch state. The mailbox is the server's fixed sender. */
export function senderLine(sendingEnabled: boolean, senderMailbox: string, replyTo: string): string {
  return sendingEnabled ? PURCHASE_BUILD_TEXT.senderOn(replyTo, senderMailbox) : PURCHASE_BUILD_TEXT.senderOff(replyTo, senderMailbox);
}

/** "No active supplier for this service yet. Add a supplier first, then come back." (same words and link as "Add a rate"). */
export function NoSupplierNotice() {
  return (
    <Notice tone="info">
      <p>
        {RATE_REQUEST_TEXT.noSupplier} <Link href={SUPPLIERS_PATH}>{RATE_REQUEST_TEXT.addSupplierLink}</Link> {RATE_REQUEST_TEXT.noSupplierAfterLink}
      </p>
    </Notice>
  );
}

/**
 * The supplier refused by the database is the only one listed: there is no
 * list to choose from, so say to reload or add a supplier (with the link).
 * The refusal itself is in the result line above.
 */
export function OnlySupplierRefusedNotice() {
  return (
    <Notice tone="warning">
      <p>
        {RATE_REQUEST_TEXT.onlySupplierRefused} <Link href={SUPPLIERS_PATH}>{RATE_REQUEST_TEXT.addSupplierLink.toLowerCase()}</Link> {RATE_REQUEST_TEXT.onlySupplierAfterLink}
      </p>
    </Notice>
  );
}

/** The record button, or the same button unusable with its reason (stays focusable; the reason is read with it). */
export function RecordButton({ label, pendingLabel, blockedReason }: { label: string; pendingLabel: string; blockedReason: string | null }) {
  const reasonId = useId();
  if (!blockedReason) return <Submit label={label} pendingLabel={pendingLabel} />;
  return (
    <>
      <Button type="button" aria-disabled="true" aria-describedby={reasonId} onClick={(e) => e.preventDefault()}>
        {label}
      </Button>
      <p id={reasonId} className="m-0 basis-full text-sm text-quiet">
        {blockedReason}
      </p>
    </>
  );
}

export interface EmailDrawerProps {
  kind: SupplierEmailKind;
  taskId: string;
  dealReference: string;
  task: PurchaseTaskView;
  suppliers: SupplierChoice[];
  /** Booking request: the final rate's supplier (fixed). Rate request: the first choice. */
  supplierId: string | null;
  senderName: string;
  /** Booking request only: the final tile's cost version amount (exactly what the tile shows) and its offer's room and meal plan. */
  amountPaise?: string | null;
  offerRoomType?: string | null;
  offerMealPlan?: string | null;
  expectedVersionNo?: number;
  sendingEnabled: boolean;
  action: DecisionAction;
  triggerLabel: string;
  triggerVariant?: 'primary' | 'secondary';
  /** Help under the trigger, e.g. what the booking request also does. */
  triggerHelp?: string;
  // --- Issues batch 2 (PU2) -------------------------------------------------
  /** The fixed sender (server value SUPPLIER_EMAIL_FROM). */
  senderMailbox: string;
  /** Where replies go: the signed-in person's own e-mail. */
  replyTo: string;
  /** Rate request: suppliers who sell the booked hotel (shown first; the first one starts chosen). */
  firstSupplierIds?: string[];
  /** Booking request: the final quote's per-night rates (paise), for the "Rate per night" line. */
  nightRates?: { roomPaise: string; extraBedPaise: string | null; noBedPaise: string | null } | null;
}

interface Problems {
  to?: string;
  cc?: string;
  subject?: string;
  body?: string;
}

export function SupplierEmailDrawer(props: EmailDrawerProps) {
  const { kind, taskId, task, dealReference, suppliers, senderName, sendingEnabled, action, triggerLabel, triggerVariant = 'secondary', triggerHelp } = props;
  const base = useId();
  const [open, setOpen] = useState(false);
  const firstIds = props.firstSupplierIds ?? NO_IDS;
  const [supplierId, setSupplierId] = useState(() => initialSupplierId(props.supplierId, suppliers, firstIds));
  const supplier = suppliers.find((s) => s.supplierId === supplierId) ?? null;
  const draftFor = (s: SupplierChoice | null) => {
    // One source for drafts: the procurement module's pure builder (subject with the Deal ID, no selling price).
    return buildSupplierEmailDraft({
      kind,
      task,
      greetingName: s ? `${s.name} team` : 'Reservations team',
      senderName,
      agreedRatePaise: kind === 'booking_request' ? (props.amountPaise ?? null) : null,
      offerRoomType: props.offerRoomType ?? null,
      offerMealPlan: props.offerMealPlan ?? null,
      nightRates: kind === 'booking_request' ? (props.nightRates ?? null) : null,
    });
  };
  const [to, setTo] = useState(supplier?.email ?? '');
  const [cc, setCc] = useState('');
  const [subject, setSubject] = useState(() => draftFor(supplier).subject);
  const [body, setBody] = useState(() => draftFor(supplier).body);
  const [problems, setProblems] = useState<Problems>({});
  const [copied, setCopied] = useState<string | null>(null);
  const flash = useWorkFlash();
  const [state, run] = useActionState(async (prev: UiResult | null, fd: FormData) => {
    const result = await guard(action)(prev as never, fd);
    // The tile may swap this drawer's trigger after the save ("Send booking request again"): keep the result on the page.
    if (result.ok) flash(result.message);
    return result;
  }, null);
  const requestId = useRequestId(state);
  const blockedReason = recordBlockedReason(kind, supplier, suppliers.length > 0);
  // A refusal from the server that names a field marks that field too (the reason is in the result line).
  const refused = state && !state.ok && 'field' in state && typeof state.field === 'string' ? state.field : null;
  const serverError = (name: keyof Problems | 'supplierId') => (refused === name && state && !state.ok ? state.message : undefined);

  const ccList = splitEmails(cc);
  const changeSupplier = (id: string) => {
    setSupplierId(id);
    const s = suppliers.find((x) => x.supplierId === id) ?? null;
    setTo(s?.email ?? '');
    const d = draftFor(s);
    setSubject(d.subject);
    setBody(d.body);
  };

  const check = (): Problems => {
    const p: Problems = {};
    if (!isEmailShaped(to.trim())) p.to = 'Enter the supplier’s e-mail address, like name@hotel.com.';
    if (ccList.length > SUPPLIER_EMAIL_MAX_CC) p.cc = `At most ${SUPPLIER_EMAIL_MAX_CC} addresses in Cc.`;
    else if (ccList.some((c) => !isEmailShaped(c))) p.cc = 'One Cc address is not an e-mail address. Separate addresses with commas.';
    if (subject.trim().length === 0 || subject.length > SUPPLIER_EMAIL_SUBJECT_MAX) p.subject = `Write a subject of up to ${SUPPLIER_EMAIL_SUBJECT_MAX} characters.`;
    if (body.trim().length === 0 || body.length > SUPPLIER_EMAIL_BODY_MAX) p.body = `Write a message of up to ${SUPPLIER_EMAIL_BODY_MAX} characters.`;
    return p;
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(draftAsText({ to: to.trim(), cc: ccList, subject, body }));
      setCopied('Draft copied. Paste it into your e-mail.');
    } catch {
      setCopied('Your browser did not allow copying. Select the message and copy it by hand.');
    }
  };

  // PU2 (item 13): the message only, for WhatsApp. Nothing is sent to the server or recorded.
  const copyWhatsApp = async () => {
    try {
      await navigator.clipboard.writeText(draftAsWhatsApp(body));
      setCopied(PURCHASE_BUILD_TEXT.whatsappCopied);
    } catch {
      setCopied('Your browser did not allow copying. Select the message and copy it by hand.');
    }
  };

  const T = PURCHASE_BUILD_TEXT;
  const title = kind === 'rate_request' ? 'Ask the supplier for rates' : 'Send the booking request';
  const submitLabel = sendingEnabled ? T.sendLabel : T.markAsSentLabel;
  const field = (name: keyof Problems) => `${base}-${name}`;

  return (
    <Drawer open={open} onOpenChange={setOpen}>
      <div className="flex flex-col items-start gap-1">
        <DrawerTrigger asChild>
          <Button variant={triggerVariant} aria-describedby={triggerHelp ? `${base}-trigger-help` : undefined}>
            {kind === 'rate_request' ? <Mail aria-hidden="true" /> : <Send aria-hidden="true" />}
            {triggerLabel}
          </Button>
        </DrawerTrigger>
        {triggerHelp ? (
          <p id={`${base}-trigger-help`} className="m-0 max-w-prose text-sm text-quiet">
            {triggerHelp}
          </p>
        ) : null}
      </div>
      <DrawerContent className="w-[min(40rem,100vw)] max-sm:rounded-none" closeLabel="Close the e-mail">
        <DrawerHeader>
          <DrawerTitle className="m-0 text-lg font-semibold text-ink">{title}</DrawerTitle>
          <DrawerDescription className="m-0 text-sm text-quiet">
            {dealReference} · {task.itemTitle}
          </DrawerDescription>
        </DrawerHeader>
        <DrawerBody className="flex flex-col gap-4">
          {state?.ok ? (
            <>
              <ResultLine state={state} />
              <div>
                <Button variant="secondary" onClick={() => setOpen(false)}>
                  Close
                </Button>
              </div>
            </>
          ) : (
            <HandForm
              action={run}
              noValidate
              aria-label={title}
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                if (blockedReason) {
                  e.preventDefault();
                  return;
                }
                const p = check();
                setProblems(p);
                const first = (Object.keys(p) as Array<keyof Problems>)[0];
                if (first) {
                  e.preventDefault();
                  document.getElementById(field(first))?.focus();
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault();
              }}
            >
              <ResultLine state={state} />
              <Notice tone="info">
                <p>{senderLine(sendingEnabled, props.senderMailbox, props.replyTo)}</p>
              </Notice>
              <Hidden
                fields={{
                  taskId,
                  supplierId,
                  requestId,
                  ...(props.expectedVersionNo !== undefined ? { expectedVersionNo: props.expectedVersionNo } : {}),
                }}
              />
              {kind === 'rate_request' && suppliers.length === 0 ? (
                <NoSupplierNotice />
              ) : kind === 'rate_request' ? (
                <Field
                  htmlFor={`${base}-supplier`}
                  label="Supplier"
                  error={serverError('supplierId') && suppliers.length > 1 ? `${serverError('supplierId')} ${RATE_REQUEST_TEXT.chooseAnother}` : undefined}
                  extra={serverError('supplierId') && suppliers.length === 1 ? <OnlySupplierRefusedNotice /> : null}
                >
                  <SupplierPicker
                    id={`${base}-supplier`}
                    suppliers={suppliers}
                    firstIds={firstIds}
                    value={supplierId ? { supplierId } : null}
                    onChange={(value) => changeSupplier(value && 'supplierId' in value ? value.supplierId : '')}
                    invalid={!!serverError('supplierId')}
                    aria-describedby={serverError('supplierId') && suppliers.length > 1 ? `${base}-supplier-error` : undefined}
                  />
                </Field>
              ) : (
                <>
                  <p className="m-0 text-sm text-copy">
                    <span className="font-semibold text-ink">Supplier:</span> {supplier?.name ?? 'Not chosen'}
                  </p>
                  {serverError('supplierId') ? <OnlySupplierRefusedNotice /> : null}
                </>
              )}
              <Field htmlFor={field('to')} label="To" hint={supplier && !supplier.email ? 'No e-mail is saved for this supplier. Type it here; add it to the supplier record later.' : undefined} error={problems.to ?? serverError('to')}>
                <Input
                  id={field('to')}
                  name="to"
                  type="email"
                  inputMode="email"
                  autoComplete="off"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  maxLength={254}
                  invalid={!!(problems.to ?? serverError('to'))}
                  aria-describedby={fieldDescribedBy(field('to'), { hint: supplier && !supplier.email, error: problems.to ?? serverError('to') })}
                />
              </Field>
              <Field htmlFor={field('cc')} label="Cc" optional hint="Several addresses: separate them with commas." error={problems.cc ?? serverError('cc')}>
                <Input
                  id={field('cc')}
                  name="cc"
                  inputMode="email"
                  autoComplete="off"
                  value={cc}
                  onChange={(e) => setCc(e.target.value)}
                  invalid={!!(problems.cc ?? serverError('cc'))}
                  aria-describedby={fieldDescribedBy(field('cc'), { hint: true, error: problems.cc ?? serverError('cc') })}
                />
              </Field>
              <Field htmlFor={field('subject')} label="Subject" error={problems.subject ?? serverError('subject')}>
                <Input
                  id={field('subject')}
                  name="subject"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  maxLength={SUPPLIER_EMAIL_SUBJECT_MAX}
                  invalid={!!(problems.subject ?? serverError('subject'))}
                  aria-describedby={fieldDescribedBy(field('subject'), { error: problems.subject ?? serverError('subject') })}
                />
              </Field>
              <Field htmlFor={field('body')} label="Message" error={problems.body ?? serverError('body')}>
                <Textarea
                  id={field('body')}
                  name="body"
                  rows={12}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  maxLength={SUPPLIER_EMAIL_BODY_MAX}
                  invalid={!!(problems.body ?? serverError('body'))}
                  aria-describedby={fieldDescribedBy(field('body'), { error: problems.body ?? serverError('body') })}
                  className="font-mono text-sm sm:text-sm"
                />
              </Field>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={copy}>
                  <Copy aria-hidden="true" />
                  {T.copyDraftLabel}
                </Button>
                <Button type="button" variant="secondary" onClick={copyWhatsApp}>
                  <MessageCircle aria-hidden="true" />
                  {T.copyWhatsappLabel}
                </Button>
                <a href={buildMailtoHref({ to: to.trim(), cc: ccList, subject, body })} className={buttonVariants({ variant: 'secondary' })}>
                  <Mail aria-hidden="true" />
                  {T.openInEmailAppLabel}
                </a>
                <RecordButton label={submitLabel} pendingLabel={sendingEnabled ? 'Sending…' : 'Recording…'} blockedReason={blockedReason} />
              </div>
              <p className="m-0 text-sm text-quiet">{T.whatsappNotRecorded}</p>
              <p role="status" aria-live="polite" className="m-0 text-sm text-quiet">
                {copied}
              </p>
            </HandForm>
          )}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
}
