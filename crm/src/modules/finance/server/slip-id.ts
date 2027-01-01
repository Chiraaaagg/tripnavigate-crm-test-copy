import { createHash } from 'node:crypto';

/**
 * Stable request id for the deposit slip upload of one deposit submission:
 * UUID v5 (RFC 9562) of the deposit's requestId in a fixed finance namespace.
 * A retry of the same deposit form therefore replays the same slip begin, so a
 * committed deposit returns its stored result instead of a second slip.
 */
const NAMESPACE = 'f1a7c0de-5a00-4d3e-8b5a-0000000000a5';

function bytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}

export function depositSlipRequestId(depositRequestId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.concat([bytes(NAMESPACE), Buffer.from(`deposit-slip:${depositRequestId.toLowerCase()}`, 'utf8')]))
    .digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Declutter DC4: request id of the staged receipt proof of one "Record
 * receipt" submission (same derivation as the deposit slip, another prefix).
 * A retry of the same form replays the same staged proof.
 */
export function receiptProofRequestId(receiptRequestId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.concat([bytes(NAMESPACE), Buffer.from(`receipt-proof:${receiptRequestId.toLowerCase()}`, 'utf8')]))
    .digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Batch 4 (BN3): request id of the proof file posted with one "Send to
 * Accounts" report (same derivation as the receipt proof, another prefix). A
 * retry of the same report form (same report request id, replayed as
 * 'existing') begins the same proof row, so the file is never stored twice.
 */
export function claimProofRequestId(reportRequestId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.concat([bytes(NAMESPACE), Buffer.from(`claim-proof:${reportRequestId.toLowerCase()}`, 'utf8')]))
    .digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Declutter DC4: the request id the database gives an inner step of a DC
 * command, authz.dc_request(tag, request) = md5('dc-' || tag || ':' || request)::uuid
 * (20261214000410). The "Record receipt" fallback records with the id of the
 * inner record step, so a retry of the same form never makes a second receipt.
 */
export function dcInnerRequestId(tag: 'record' | 'claim', requestId: string): string {
  const h = createHash('md5').update(`dc-${tag}:${requestId.toLowerCase()}`, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
