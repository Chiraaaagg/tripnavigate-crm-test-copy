import { describe, expect, it } from 'vitest';
import {
  AccountsClaimViewSchema,
  ClaimProofBeginResultSchema,
  ClaimProofDownloadSchema,
  ClaimProofFinishResultSchema,
  ClaimProofRemoveResultSchema,
  SalesPaymentClaimsSchema,
} from '@/modules/finance/dto';
import { claimReportProofFile, FINANCE_FIELD as F, parseClaimProofAttachForm, parseClaimProofRemoveForm } from '@/modules/finance/forms';

/*
 * Batch 4 (BN3, owner issue 12, contract 3.5): the proof Sales attaches to a
 * reported payment. The read shapes parse with and without the new keys (a
 * database before 20261219000220 still parses: proofs [] and canAttachProof
 * false), the command results are strict, and the attach and remove forms
 * name what is missing. Synthetic ids and file names only.
 */

const DEAL = 'd0000000-0000-4000-8000-000000000001';
const CLAIM = 'c0000000-0000-4000-8000-000000000001';
const PROOF = 'f0000000-0000-4000-8000-000000000001';
const PROOF2 = 'f0000000-0000-4000-8000-000000000002';
const REQUEST = 'e0000000-0000-4000-8000-000000000001';
const ENTITY = 'a0000000-0000-4000-8000-000000000001';
const PATH = `${ENTITY}/claim-proof/${CLAIM}/${PROOF}`;

const SALES_CLAIM = {
  claimId: CLAIM,
  status: 'reported',
  displayStatus: 'reported',
  amountPaise: '1000000',
  mode: 'upi',
  reference: 'UPI226700001234',
  chequeNumber: null,
  chequeDate: null,
  paidOn: '2026-10-12',
  payerName: 'Synthetic Customer',
  note: null,
  destinationLabel: 'Synthetic UPI',
  receiptAmountPaise: null,
  notReceivedReason: null,
  reportedByName: 'Synthetic Sales',
  reportedAt: '2026-10-12T06:30:00Z',
  rowVersion: 1,
  canWithdraw: true,
};

const salesClaims = (claim: Record<string, unknown>) => ({
  dealId: DEAL,
  sellingTotalPaise: '4000000',
  reportedPaise: '1000000',
  confirmedPaise: '0',
  balancePaise: '4000000',
  canReport: true,
  reportBlock: null,
  destinations: [],
  claims: [claim],
});

const ACCOUNTS_CLAIM = {
  claimId: CLAIM,
  status: 'reported',
  displayStatus: 'reported',
  amountPaise: '1000000',
  mode: 'upi',
  reference: 'UPI226700001234',
  chequeNumber: null,
  chequeDate: null,
  paidOn: '2026-10-12',
  payerName: 'Synthetic Customer',
  note: null,
  destination: null,
  bookingVersionNo: 1,
  reportedByName: 'Synthetic Sales',
  reportedAt: '2026-10-12T06:30:00Z',
  linkedReceiptId: null,
  linkedReceiptNo: null,
  linkKind: null,
  linkReason: null,
  linkedByName: null,
  linkedAt: null,
  closedReason: null,
  closedByName: null,
  closedAt: null,
  rowVersion: 1,
  possibleReceiptIds: [],
  actions: { recordReceipt: null, linkReceipt: null, markNotReceived: null },
};

describe('Sales claims read: proofs and canAttachProof', () => {
  it('without the new keys: proofs [] and canAttachProof false', () => {
    const parsed = SalesPaymentClaimsSchema.parse(salesClaims(SALES_CLAIM));
    expect(parsed.claims[0]!.proofs).toEqual([]);
    expect(parsed.claims[0]!.canAttachProof).toBe(false);
  });

  it('with the new keys: stored and failed rows, in order', () => {
    const proofs = [
      { proofId: PROOF, fileName: 'synthetic-upi.png', status: 'stored' },
      { proofId: PROOF2, fileName: 'synthetic-slip.pdf', status: 'failed' },
    ];
    const parsed = SalesPaymentClaimsSchema.parse(salesClaims({ ...SALES_CLAIM, proofs, canAttachProof: true }));
    expect(parsed.claims[0]!.proofs).toEqual(proofs);
    expect(parsed.claims[0]!.canAttachProof).toBe(true);
  });

  it('refuses a removed or pending row and a proof without a file name', () => {
    expect(() => SalesPaymentClaimsSchema.parse(salesClaims({ ...SALES_CLAIM, proofs: [{ proofId: PROOF, fileName: 'x.pdf', status: 'removed' }] }))).toThrow();
    expect(() => SalesPaymentClaimsSchema.parse(salesClaims({ ...SALES_CLAIM, proofs: [{ proofId: PROOF, fileName: 'x.pdf', status: 'pending' }] }))).toThrow();
    expect(() => SalesPaymentClaimsSchema.parse(salesClaims({ ...SALES_CLAIM, proofs: [{ proofId: PROOF, fileName: '', status: 'stored' }] }))).toThrow();
  });
});

describe('Accounts claim read: proofs', () => {
  it('without the key: proofs []', () => {
    expect(AccountsClaimViewSchema.parse(ACCOUNTS_CLAIM).proofs).toEqual([]);
  });

  it('with the key: the stored files with who attached them', () => {
    const proofs = [
      { proofId: PROOF, fileName: 'synthetic-upi.png', mime: 'image/png', sizeBytes: 2048, uploadedByName: 'Synthetic Sales', storedAt: '2026-10-12T06:31:00Z' },
      { proofId: PROOF2, fileName: 'synthetic-slip.pdf', mime: 'application/pdf', sizeBytes: 4096, uploadedByName: null, storedAt: '2026-10-12T06:32:00Z' },
    ];
    expect(AccountsClaimViewSchema.parse({ ...ACCOUNTS_CLAIM, proofs }).proofs).toEqual(proofs);
  });

  it('refuses a file of size 0', () => {
    expect(() =>
      AccountsClaimViewSchema.parse({ ...ACCOUNTS_CLAIM, proofs: [{ proofId: PROOF, fileName: 'x.pdf', mime: 'application/pdf', sizeBytes: 0, uploadedByName: null, storedAt: '2026-10-12T06:31:00Z' }] }),
    ).toThrow();
  });
});

describe('proof command results', () => {
  it('begin: created or existing with a generated path', () => {
    expect(ClaimProofBeginResultSchema.parse({ outcome: 'created', proofId: PROOF, objectPath: PATH })).toEqual({ outcome: 'created', proofId: PROOF, objectPath: PATH });
    expect(ClaimProofBeginResultSchema.parse({ outcome: 'existing', proofId: PROOF, objectPath: PATH }).outcome).toBe('existing');
    expect(() => ClaimProofBeginResultSchema.parse({ outcome: 'created', proofId: PROOF, objectPath: `${ENTITY}/receipt/${CLAIM}/${PROOF}` })).toThrow();
    expect(() => ClaimProofBeginResultSchema.parse({ outcome: 'created', proofId: PROOF, objectPath: `../${PATH}` })).toThrow();
  });

  it('finish: stored or failed only', () => {
    expect(ClaimProofFinishResultSchema.parse({ proofId: PROOF, status: 'stored' }).status).toBe('stored');
    expect(ClaimProofFinishResultSchema.parse({ proofId: PROOF, status: 'failed' }).status).toBe('failed');
    expect(() => ClaimProofFinishResultSchema.parse({ proofId: PROOF, status: 'pending' })).toThrow();
  });

  it('remove: the object path, or null when it was already removed', () => {
    expect(ClaimProofRemoveResultSchema.parse({ proofId: PROOF, status: 'removed', objectPath: PATH }).objectPath).toBe(PATH);
    expect(ClaimProofRemoveResultSchema.parse({ proofId: PROOF, status: 'removed', objectPath: null }).objectPath).toBeNull();
    expect(() => ClaimProofRemoveResultSchema.parse({ proofId: PROOF, status: 'stored', objectPath: PATH })).toThrow();
  });

  it('download: path, file name and type', () => {
    expect(ClaimProofDownloadSchema.parse({ objectPath: PATH, fileName: 'synthetic-upi.png', mime: 'image/png' }).fileName).toBe('synthetic-upi.png');
    expect(() => ClaimProofDownloadSchema.parse({ objectPath: 'elsewhere/file.png', fileName: 'x.png', mime: 'image/png' })).toThrow();
  });
});

function fd(fields: Record<string, string>, file?: Blob): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  if (file) f.append(F.claimProofFile, file, 'synthetic-proof.pdf');
  return f;
}

const PDF = new Blob(['%PDF-1.4 synthetic'], { type: 'application/pdf' });

describe('parseClaimProofAttachForm', () => {
  it('reads claim, request, Deal and the file', () => {
    const parsed = parseClaimProofAttachForm(fd({ [F.claimId]: CLAIM, [F.requestId]: REQUEST, [F.dealId]: DEAL }, PDF));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toMatchObject({ claimId: CLAIM, requestId: REQUEST, dealId: DEAL });
    expect(parsed.value.file.size).toBe(PDF.size);
  });

  it('names the file field when no file (or an empty one) was chosen', () => {
    const none = parseClaimProofAttachForm(fd({ [F.claimId]: CLAIM, [F.requestId]: REQUEST }));
    expect(none).toEqual({ ok: false, fieldErrors: { [F.claimProofFile]: 'Choose a PDF, JPG, PNG or WebP file up to 4 MB.' } });
    const empty = parseClaimProofAttachForm(fd({ [F.claimId]: CLAIM, [F.requestId]: REQUEST }, new Blob([], { type: 'application/pdf' })));
    expect(empty.ok).toBe(false);
  });

  it('a form without claim or request id is out of date', () => {
    const parsed = parseClaimProofAttachForm(fd({ [F.claimId]: 'not-a-uuid', [F.requestId]: REQUEST }, PDF));
    expect(parsed).toEqual({ ok: false, fieldErrors: { _form: 'This form is out of date. Reload the page.' } });
    expect(parseClaimProofAttachForm(fd({ [F.claimId]: CLAIM }, PDF)).ok).toBe(false);
  });

  it('a Deal id is optional (only used to refresh pages)', () => {
    const parsed = parseClaimProofAttachForm(fd({ [F.claimId]: CLAIM, [F.requestId]: REQUEST }, PDF));
    expect(parsed.ok && parsed.value.dealId).toBeNull();
  });
});

describe('parseClaimProofRemoveForm', () => {
  it('reads the proof and the Deal', () => {
    expect(parseClaimProofRemoveForm(fd({ [F.proofId]: PROOF, [F.dealId]: DEAL }))).toEqual({ ok: true, value: { proofId: PROOF, dealId: DEAL } });
  });
  it('a form without a valid proof id is out of date', () => {
    expect(parseClaimProofRemoveForm(fd({ [F.proofId]: 'x' }))).toEqual({ ok: false, fieldErrors: { _form: 'This form is out of date. Reload the page.' } });
  });
});

describe('claimReportProofFile', () => {
  it('returns the chosen file, or null when none or an empty one was posted', () => {
    expect(claimReportProofFile(fd({}, PDF))?.size).toBe(PDF.size);
    expect(claimReportProofFile(fd({}))).toBeNull();
    expect(claimReportProofFile(fd({}, new Blob([])))).toBeNull();
  });
});
