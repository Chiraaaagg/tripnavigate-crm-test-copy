'use client';

import { CircleAlert, FileText } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn, focusRing } from '@/components/ui/cn';
import {
  CLAIM_PROOF_MAX_BYTES,
  CLAIM_PROOF_TEXT,
  claimProofHref,
  type ClaimProofAccountsView,
  type ClaimProofSalesView,
} from '@/modules/finance/contracts';
import { EVIDENCE_MIME_TYPES } from '@/modules/fulfilment/contracts';
import { guard, type UiResult } from '../booking-forms';
import { isSessionEnded, SignInNewTabLink } from './session-link';
import { errorText, newRequestId, normaliseResult } from './form-kit';
import type { B11Action } from './shapes';

/*
 * Batch 4 (BN3, contract 4.6): proof files Sales attaches to a reported
 * payment. SalesClaimProofs sits on a reported payment row (book-claims.tsx
 * ClaimRow): each stored file as a link, a file whose upload did not finish,
 * "Remove" while the payment is still reported, and "Attach proof" (choosing
 * a file uploads it at once, like the Customer's OK box). Without the attach
 * and remove actions (for example the Deal page before its wiring) the files
 * show as links only. AccountsClaimProofs is the value of the "Proof from
 * Sales" row on the Accounts check card. A proof is never money; the
 * database decides who may open a file (the link answers 404 otherwise).
 */

async function run(action: B11Action, fd: FormData): Promise<UiResult> {
  return normaliseResult(await guard(action as never)(null, fd)) as UiResult;
}

/** Same check as the server, before anything is sent. */
export function claimProofFileOk(file: { size: number; type: string }): boolean {
  return file.size > 0 && file.size <= CLAIM_PROOF_MAX_BYTES && (EVIDENCE_MIME_TYPES as readonly string[]).includes(file.type);
}

export function SalesClaimProofs({
  claimId,
  dealId,
  proofs,
  canAttach,
  editable,
  attachAction,
  removeAction,
}: {
  claimId: string;
  dealId: string;
  proofs: readonly ClaimProofSalesView[];
  /** The database says this payment can take one more file (canAttachProof). */
  canAttach: boolean;
  /** The payment is still reported (files may be removed). */
  editable: boolean;
  attachAction?: B11Action;
  removeAction?: B11Action;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [signIn, setSignIn] = useState(false);
  const [key, setKey] = useState(0);
  const inputId = `bk-claim-${claimId}-proof`;
  const hintId = `${inputId}-hint`;

  const attach = async (file: File | undefined) => {
    if (!file || !attachAction || busy) return;
    if (!claimProofFileOk(file)) {
      setProblem(CLAIM_PROOF_TEXT.fileRefused);
      setKey((k) => k + 1);
      return;
    }
    setBusy(true);
    setProblem(null);
    setSignIn(false);
    const fd = new FormData();
    fd.set('dealId', dealId);
    fd.set('claimId', claimId);
    fd.set('requestId', newRequestId());
    fd.set('claimProofFile', file);
    const r = await run(attachAction, fd);
    setBusy(false);
    setKey((k) => k + 1);
    if (r.ok) router.refresh();
    else {
      setProblem(errorText(r));
      setSignIn(isSessionEnded(r));
    }
  };

  const remove = async (proofId: string) => {
    if (!removeAction || busy) return;
    setBusy(true);
    setProblem(null);
    setSignIn(false);
    const fd = new FormData();
    fd.set('dealId', dealId);
    fd.set('proofId', proofId);
    const r = await run(removeAction, fd);
    setBusy(false);
    if (r.ok) router.refresh();
    else {
      setProblem(errorText(r));
      setSignIn(isSessionEnded(r));
    }
  };

  const showAttach = Boolean(attachAction) && canAttach;
  if (proofs.length === 0 && !showAttach) return null;
  return (
    <div className="flex flex-col gap-2" data-slot="claim-proofs">
      {proofs.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0" aria-label="Proof files">
          {proofs.map((p) => (
            <li key={p.proofId} className="flex flex-wrap items-center justify-between gap-2 rounded-chip border border-line bg-card px-2.5 py-1.5 text-sm">
              <span className="inline-flex min-w-0 items-center gap-1.5 wrap-anywhere">
                <FileText aria-hidden="true" className="size-4 shrink-0" />
                {p.status === 'stored' ? (
                  <>
                    Proof:{' '}
                    <a href={claimProofHref(p.proofId)} rel="noopener" className={cn('text-copy underline underline-offset-4', focusRing)}>
                      {p.fileName}
                    </a>
                  </>
                ) : (
                  <span>{CLAIM_PROOF_TEXT.notFinished.replace('{file}', p.fileName)}</span>
                )}
              </span>
              {editable && removeAction ? (
                <Button variant="link" size="sm" disabled={busy} onClick={() => void remove(p.proofId)}>
                  Remove<span className="sr-only"> {p.fileName}</span>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {showAttach ? (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={inputId} className="text-sm font-semibold text-ink">
            {CLAIM_PROOF_TEXT.attach}
          </label>
          <input
            key={key}
            id={inputId}
            type="file"
            accept={EVIDENCE_MIME_TYPES.join(',')}
            aria-describedby={hintId}
            disabled={busy}
            onChange={(e) => void attach(e.target.files?.[0])}
            className={cn('block w-full text-base text-ink file:mr-3 file:cursor-pointer file:rounded-control file:border file:border-line-strong file:bg-card file:px-3 file:py-1.5 file:font-semibold file:text-ink', focusRing)}
          />
          <p id={hintId} className="m-0 text-sm text-quiet" aria-live="polite">
            {busy ? CLAIM_PROOF_TEXT.uploading : 'PDF, JPG, PNG or WebP, up to 4 MB.'}
          </p>
        </div>
      ) : null}
      {problem ? (
        <p role="alert" className="m-0 flex items-start gap-1.5 text-sm font-medium text-status-danger">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          {problem}
        </p>
      ) : null}
      {problem && signIn ? <SignInNewTabLink /> : null}
    </div>
  );
}

/** The value of the "Proof from Sales" row on the Accounts check card. */
export function AccountsClaimProofs({ proofs }: { proofs: readonly ClaimProofAccountsView[] | undefined }) {
  if (!proofs || proofs.length === 0) return <span className="text-quiet">{CLAIM_PROOF_TEXT.accountsNone}</span>;
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {proofs.map((p) => (
        <li key={p.proofId} className="wrap-anywhere">
          <a href={claimProofHref(p.proofId)} rel="noopener" className={cn('text-copy underline underline-offset-4', focusRing)}>
            {p.fileName}
          </a>
          {p.uploadedByName ? (
            <span className="text-sm text-quiet">
              {' '}
              {CLAIM_PROOF_TEXT.attachedBy.replace('{name}', p.uploadedByName)}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
