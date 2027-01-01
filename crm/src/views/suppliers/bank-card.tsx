'use client';

import { CircleCheck, Clock, Landmark } from 'lucide-react';
import { useActionState, useEffect, useId, useRef, useState } from 'react';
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
import { StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader, CardTitle } from '@/components/ui/card';
import { Drawer, DrawerBody, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle, DrawerTrigger } from '@/components/ui/drawer';
import { Field, fieldDescribedBy } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { SummaryList, SummaryRow } from '@/components/ui/summary-list';
import { dayText } from '@/lib/format';
import { refusalTitle } from '@/lib/unknown-outcome';
import { PA_BANK_CARD_ID, PA_BANK_HOLDER_MAX, PA_BANK_NAME_MAX, PA_BANK_TEXT, PA_FIELD, type PaBankCard } from '@/modules/payment-approval/contracts';
import { normaliseAccountNumber, normaliseIfsc } from '@/modules/payment-approval/forms';
import { guard, Hidden, ResultLine, Submit, useRequestId, type DecisionAction, type UiResult } from '../accounts/supplier-forms';

/*
 * Payment approval (contract batch 3, section 8.4; owner, 16 December 2026):
 * the "Bank details" card on a supplier's Details tab (anchor bank-details),
 * mounted by the route when supplier_bank_card() says `open`. Purchase types
 * the supplier's bank details; Accounts (or the Manager) checks them against
 * the supplier's cancelled cheque or bank letter before any payment, and
 * never the person who typed them. Changing them puts payments to this
 * supplier on hold until they are checked again. Only Accounts sees the full
 * account number (the read sends it to Accounts only); everyone else sees
 * "ending <last 4>". The typed account numbers are never sent back after a
 * refusal. The database decides every rule again.
 */

export interface BankCardActions {
  /** addBankDetailsAction. */
  add: DecisionAction;
  /** checkBankDetailsAction. */
  check: DecisionAction;
}

/** The state line under the title (pure; unit-tested). */
export function bankStateLine(card: PaBankCard): string {
  const T = PA_BANK_TEXT;
  const who = (name: string | null) => name ?? 'a colleague';
  if (card.state === 'none') return T.none;
  if (card.state === 'to_check') return card.addedAt ? T.typedBy(who(card.addedByName), dayText(card.addedAt)) : '';
  return card.checkedAt ? T.checkedBy(who(card.checkedByName), dayText(card.checkedAt)) : '';
}

/** The account number as this viewer may see it (pure; unit-tested). */
export function bankAccountText(card: PaBankCard): string | null {
  if (card.accountNumber) return card.accountNumber;
  return card.accountLast4 ? PA_BANK_TEXT.ending(card.accountLast4) : null;
}

/**
 * "Typed by you. Another person in Accounts checks them." The read says so when it sends typedByYou; without
 * it, a checker (Accounts or Manager, who see waitingPayments) who may not check details still to check typed them.
 */
export function bankTypedByYou(card: PaBankCard): boolean {
  if (card.state !== 'to_check') return false;
  if (typeof card.typedByYou === 'boolean') return card.typedByYou;
  return !card.can.check && card.waitingPayments !== null;
}

export function BankCard({
  id = PA_BANK_CARD_ID,
  supplierId,
  supplierName,
  card,
  actions,
  headingLevel = 2,
  preview,
}: {
  id?: string;
  supplierId: string;
  supplierName: string;
  /** loadBankCard; the route mounts the card only when `open` is true. */
  card: PaBankCard;
  actions: BankCardActions;
  headingLevel?: 2 | 3;
  /** Preview gallery only: open the drawer or the check dialog on load. */
  preview?: { drawer?: boolean; check?: boolean };
}) {
  const T = PA_BANK_TEXT;
  const headingId = `${id}-title`;
  // Review fix: a successful check refreshes the card to "checked", which removes the check button (and any line
  // it showed) in the same commit as the result. The card reads the result from the action itself and keeps the
  // confirmation in its own live region.
  const [checkDone, setCheckDone] = useState<string | null>(null);
  const check: DecisionAction = async (prev, formData) => {
    const result = await actions.check(prev, formData);
    if (result.ok) setCheckDone(result.message);
    return result;
  };
  if (!card.open) return null;
  const stateLine = bankStateLine(card);
  const account = bankAccountText(card);
  const typedByYou = bankTypedByYou(card);
  const waiting = card.waitingPayments ?? 0;

  return (
    <Card id={id} aria-labelledby={headingId} role="region" className="scroll-mt-18">
      <CardHeader>
        <CardTitle id={headingId} level={headingLevel}>
          {T.title}
        </CardTitle>
        {card.state === 'to_check' ? (
          <StatusBadge tone="warning" icon={Clock} wrap>
            {T.toCheckBadge}
          </StatusBadge>
        ) : card.state === 'checked' ? (
          <StatusBadge tone="success" icon={CircleCheck} wrap>
            {T.checkedBadge}
          </StatusBadge>
        ) : null}
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        {stateLine ? <p className="m-0 text-sm text-copy">{stateLine}</p> : null}
        {card.state !== 'none' ? (
          <SummaryList aria-label={T.title}>
            <SummaryRow label={T.holder}>{card.accountHolder ?? ''}</SummaryRow>
            <SummaryRow label={T.bank}>{card.bankName ?? ''}</SummaryRow>
            <SummaryRow label={T.ifsc}>
              <span className="font-mono">{card.ifsc ?? ''}</span>
            </SummaryRow>
            <SummaryRow label={T.accountNumber}>
              <span className={card.accountNumber ? 'font-mono tabular-nums' : undefined}>{account ?? ''}</span>
            </SummaryRow>
          </SummaryList>
        ) : null}
        {waiting > 0 && card.state === 'to_check' ? (
          <Notice tone="warning" role="status">
            <p>{T.waiting(waiting)}</p>
          </Notice>
        ) : null}
        {typedByYou ? <p className="m-0 text-sm text-quiet">{T.typedByYou}</p> : null}
        {card.can.add || (card.can.check && card.state === 'to_check' && card.revisionNo !== null) ? (
          <div className="flex flex-wrap items-start gap-2">
            {card.can.check && card.state === 'to_check' && card.revisionNo !== null ? (
              <CheckBankButton supplierId={supplierId} revisionNo={card.revisionNo} action={check} initialOpen={preview?.check} />
            ) : null}
            {card.can.add ? (
              <BankDrawer supplierId={supplierId} supplierName={supplierName} change={card.state !== 'none'} action={actions.add} initialOpen={preview?.drawer} />
            ) : null}
          </div>
        ) : null}
        <p role="status" className={checkDone ? 'm-0 text-sm text-copy' : 'sr-only'} data-slot="bank-check-done">
          {checkDone}
        </p>
      </CardBody>
    </Card>
  );
}

type Problems = Partial<Record<'holder' | 'bank' | 'ifsc' | 'account' | 'again', string>>;

/** The database's hint (the refused input) to the field it highlights. */
const HINT_TO_FIELD: Readonly<Record<string, keyof Problems>> = {
  [PA_FIELD.accountHolder]: 'holder',
  [PA_FIELD.bankName]: 'bank',
  [PA_FIELD.ifsc]: 'ifsc',
  [PA_FIELD.accountNumber]: 'account',
  [PA_FIELD.accountNumberAgain]: 'again',
};

/** Every problem of the bank form, in screen order (pure; unit-tested). */
export function bankFormProblems(v: { holder: string; bank: string; ifsc: string; account: string; again: string }): Problems {
  const T = PA_BANK_TEXT;
  const p: Problems = {};
  if (v.holder.trim() === '') p.holder = T.holderMissing;
  if (v.bank.trim() === '') p.bank = T.bankMissing;
  if (!normaliseIfsc(v.ifsc)) p.ifsc = T.ifscInvalid;
  const account = normaliseAccountNumber(v.account);
  if (!account) p.account = T.accountInvalid;
  else if (v.again.replace(/\s+/g, '') !== account) p.again = T.accountMismatch;
  return p;
}

function BankDrawer({
  supplierId,
  supplierName,
  change,
  action,
  initialOpen = false,
}: {
  supplierId: string;
  supplierName: string;
  change: boolean;
  action: DecisionAction;
  initialOpen?: boolean;
}) {
  const T = PA_BANK_TEXT;
  const base = useId();
  const field = (n: string) => `${base}-${n}`;
  const [open, setOpen] = useState(initialOpen);
  const [holder, setHolder] = useState('');
  const [bank, setBank] = useState('');
  const [ifsc, setIfsc] = useState('');
  const [account, setAccount] = useState('');
  const [again, setAgain] = useState('');
  const [problems, setProblems] = useState<Problems>({});
  const [state, run] = useActionState(async (prev: UiResult | null, fd: FormData): Promise<UiResult> => {
    const result = await guard(action)(prev as never, fd);
    if (result.ok) {
      setAccount('');
      setAgain('');
    }
    return result;
  }, null);
  const requestId = useRequestId(state);
  const hint = state && !state.ok ? (state as { field?: unknown }).field : null;
  const refused = typeof hint === 'string' ? (HINT_TO_FIELD[hint] ?? null) : null;
  const shown: Problems = refused && state && !state.ok && !problems[refused] ? { ...problems, [refused]: state.message } : problems;
  const label = change ? T.change : T.add;

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setProblems({});
      }}
    >
      <DrawerTrigger asChild>
        <Button variant={change ? 'secondary' : 'primary'}>
          <Landmark aria-hidden="true" />
          {label}
        </Button>
      </DrawerTrigger>
      <DrawerContent className="w-[min(32rem,100vw)] max-sm:rounded-none" closeLabel="Close without saving">
        <DrawerHeader>
          <DrawerTitle className="m-0 text-lg font-semibold text-ink">{label}</DrawerTitle>
          <DrawerDescription className="m-0 text-sm text-quiet">{supplierName}</DrawerDescription>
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
              aria-label={label}
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                const p = bankFormProblems({ holder, bank, ifsc, account, again });
                setProblems(p);
                const first = (['holder', 'bank', 'ifsc', 'account', 'again'] as const).find((k) => p[k]);
                if (first) {
                  e.preventDefault();
                  document.getElementById(field(first))?.focus();
                }
              }}
            >
              <ResultLine state={state} />
              <Hidden fields={{ [PA_FIELD.supplierId]: supplierId, [PA_FIELD.requestId]: requestId }} />
              <Field htmlFor={field('holder')} label={T.holderField} error={shown.holder}>
                <Input
                  id={field('holder')}
                  name={PA_FIELD.accountHolder}
                  maxLength={PA_BANK_HOLDER_MAX}
                  autoComplete="off"
                  value={holder}
                  onChange={(e) => setHolder(e.target.value)}
                  aria-invalid={shown.holder ? true : undefined}
                  aria-describedby={fieldDescribedBy(field('holder'), { error: shown.holder })}
                />
              </Field>
              <Field htmlFor={field('bank')} label={T.bankField} error={shown.bank}>
                <Input
                  id={field('bank')}
                  name={PA_FIELD.bankName}
                  maxLength={PA_BANK_NAME_MAX}
                  autoComplete="off"
                  value={bank}
                  onChange={(e) => setBank(e.target.value)}
                  aria-invalid={shown.bank ? true : undefined}
                  aria-describedby={fieldDescribedBy(field('bank'), { error: shown.bank })}
                />
              </Field>
              <Field htmlFor={field('ifsc')} label={T.ifscField} error={shown.ifsc}>
                <Input
                  id={field('ifsc')}
                  name={PA_FIELD.ifsc}
                  maxLength={11}
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  className="font-mono uppercase"
                  value={ifsc}
                  onChange={(e) => setIfsc(e.target.value)}
                  aria-invalid={shown.ifsc ? true : undefined}
                  aria-describedby={fieldDescribedBy(field('ifsc'), { error: shown.ifsc })}
                />
              </Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field htmlFor={field('account')} label={T.accountField} error={shown.account}>
                  <Input
                    id={field('account')}
                    name={PA_FIELD.accountNumber}
                    inputMode="numeric"
                    maxLength={24}
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono tabular-nums"
                    value={account}
                    onChange={(e) => setAccount(e.target.value)}
                    aria-invalid={shown.account ? true : undefined}
                    aria-describedby={fieldDescribedBy(field('account'), { error: shown.account })}
                  />
                </Field>
                <Field htmlFor={field('again')} label={T.accountAgainField} error={shown.again}>
                  <Input
                    id={field('again')}
                    name={PA_FIELD.accountNumberAgain}
                    inputMode="numeric"
                    maxLength={24}
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono tabular-nums"
                    value={again}
                    onChange={(e) => setAgain(e.target.value)}
                    aria-invalid={shown.again ? true : undefined}
                    aria-describedby={fieldDescribedBy(field('again'), { error: shown.again })}
                  />
                </Field>
              </div>
              <Notice tone="locked">
                <p>{T.formNote}</p>
              </Notice>
              <div>
                <Submit label={T.save} pendingLabel={T.saving} />
              </div>
            </HandForm>
          )}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
}

function CheckBankButton({ supplierId, revisionNo, action, initialOpen = false }: { supplierId: string; revisionNo: number; action: DecisionAction; initialOpen?: boolean }) {
  const T = PA_BANK_TEXT;
  const [open, setOpen] = useState(initialOpen);
  const [state, run, pending] = useActionState((prev: UiResult | null, fd: FormData) => guard(action)(prev as never, fd), null);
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
    <div className="flex flex-col items-start gap-1.5" data-slot="check-bank">
      <AlertDialog open={open} onOpenChange={(next) => (pending ? null : setOpen(next))}>
        <AlertDialogTrigger asChild>
          <Button variant="primary">
            <CircleCheck aria-hidden="true" />
            {T.check}
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{T.checkTitle}</AlertDialogTitle>
            <AlertDialogDescription>{T.checkEffect}</AlertDialogDescription>
          </AlertDialogHeader>
          <HandForm action={run} noValidate aria-label={T.checkTitle}>
            <AlertDialogBody>
              {state && !state.ok ? (
                <div ref={refusalRef} tabIndex={-1} className="outline-none">
                  <Notice tone="danger" role="alert" title={refusalTitle(state, 'Not changed')}>
                    <p>{state.message}</p>
                  </Notice>
                </div>
              ) : null}
              <Hidden fields={{ [PA_FIELD.supplierId]: supplierId, [PA_FIELD.revisionNo]: revisionNo }} />
            </AlertDialogBody>
            <AlertDialogFooter>
              <AlertDialogCancel asChild>
                <Button variant="secondary" disabled={pending}>
                  {T.goBack}
                </Button>
              </AlertDialogCancel>
              <Button type="submit" variant="primary" loading={pending}>
                {T.checkConfirm}
              </Button>
            </AlertDialogFooter>
          </HandForm>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
