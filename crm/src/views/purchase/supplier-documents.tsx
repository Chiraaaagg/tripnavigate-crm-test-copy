import { FileCheck2 } from 'lucide-react';
import { StatusBadge } from '@/components/ui/badge';
import { Card, CardBody, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { formatPaise } from '@/modules/deals/dto';
import { DOCUMENT_KIND_LABEL, type PaymentContextView } from '@/modules/supplier-money/contracts';
import { formatDateOnly } from '../booking-views';
import { formatIst } from '../staff-views';
import type { DecisionAction } from '../accounts/supplier-forms';
import { SupplierDocumentDrawer } from './work-forms';

/*
 * Files tab: supplier invoices and credit notes (prototype filesTab, declutter
 * DC3). Each row says "Stored": Accounts no longer reviews supplier bills, so
 * no review status and no "Original invoice missing" notice. Purchase may
 * upload after confirmation too. No payment proof is ever listed.
 */

export function SupplierDocumentsSection({
  ctx,
  documentAction,
  uploadAction,
  linkAction,
}: {
  ctx: PaymentContextView | null | 'error';
  documentAction: DecisionAction;
  uploadAction: DecisionAction;
  /** Accounts phase (S1): "link instead" after a duplicate refusal. DC3: the route passes none (the Accounts desk action is closed). */
  linkAction?: DecisionAction;
}) {
  return (
    <Card>
      <section aria-labelledby="task-supplier-docs">
        <CardHeader className="max-sm:flex-col max-sm:items-start">
          <div className="min-w-0">
            <CardTitle id="task-supplier-docs">Supplier invoices and credit notes</CardTitle>
          </div>
          {ctx && ctx !== 'error' && ctx.canUploadDocuments ? <SupplierDocumentDrawer
              taskId={ctx.taskId}
              action={documentAction}
              uploadAction={uploadAction}
              linkAction={linkAction}
              invoices={ctx.documents.filter((d) => d.kind === 'invoice' && d.status !== 'returned').map((d) => ({ id: d.id, label: `${d.number} · ${formatPaise(d.totalPaise)} · ${formatDateOnly(d.docDate)}` }))}
            /> : null}
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          {ctx === 'error' ? (
            <Notice tone="warning" role="status">
              <p>Supplier invoices could not be loaded just now. Reload the page to try again.</p>
            </Notice>
          ) : !ctx ? (
            <p className="m-0 text-quiet">Not available for this task.</p>
          ) : (
            <>
              {ctx.documents.length === 0 ? (
                <p className="m-0 text-quiet">No supplier invoice or credit note yet.</p>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Supplier invoices and credit notes">
                  {ctx.documents.map((d) => (
                    <li key={d.id} className="m-0 flex flex-col gap-1 rounded-control border border-line bg-canvas px-3.5 py-2.5">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <p className="m-0 font-medium wrap-anywhere text-ink">
                          {DOCUMENT_KIND_LABEL[d.kind]} {d.number} · <span className="tabular-nums">{formatPaise(d.totalPaise)}</span>
                          {d.gstIncluded ? ' incl. GST' : ' without GST'}
                        </p>
                        <StatusBadge tone="success" icon={FileCheck2} wrap>
                          <span className="sr-only">File: </span>
                          Stored
                        </StatusBadge>
                      </div>
                      <p className="m-0 text-sm text-quiet">
                        {d.supplierName} · dated {formatDateOnly(d.docDate)} · uploaded {formatIst(d.uploadedAt)}
                        {d.uploadedByName ? ` by ${d.uploadedByName}` : ''}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </CardBody>
      </section>
    </Card>
  );
}
