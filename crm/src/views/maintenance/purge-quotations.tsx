'use client';

import { useActionState, useState } from 'react';
import { HandForm } from '@/components/hand-form';
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { SummaryList, SummaryRow } from '@/components/ui/summary-list';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { isNothingToDelete, keptBookingText, PURGE_CONFIRM, PURGE_REASON_MAX, PURGE_TEXT, type PurgeReply, type StoredObject } from '@/modules/maintenance/purge';
import type { PurgeFormState } from '@/modules/maintenance/server/purge-actions';
import { AreaField, TextField } from '@/views/b11/controls';
import { PendingButton } from '@/views/b11/form-kit';
import { SettingsSectionHeading } from '@/views/settings/settings-frame';

/*
 * Declutter release step 9: the quotation purge page (Super Admin only, in no
 * menu). The dry run the server ran when the page opened, then the typed
 * confirmation and "Delete permanently". The words live in PURGE_TEXT.
 */

export type PurgeAction = (prev: PurgeFormState, formData: FormData) => Promise<PurgeFormState>;

/** The dry run as the page read it: the reply, or why it could not be read. */
export type PurgePreview = { kind: 'ready'; reply: PurgeReply } | { kind: 'error' } | { kind: 'not_installed' };

/** Long lists stay readable: the rest is counted, not drawn. */
const SHOWN = 500;

function Counts({ reply, done }: { reply: PurgeReply; done?: boolean }) {
  return (
    <SummaryList>
      <SummaryRow label="Quotations" numeric>
        {reply.quotations}
      </SummaryRow>
      <SummaryRow label="Quotation versions" numeric>
        {reply.quotationVersions}
      </SummaryRow>
      <SummaryRow label="Itineraries" numeric>
        {reply.itineraries}
      </SummaryRow>
      <SummaryRow label="Referral drafts" numeric>
        {reply.referralDrafts}
      </SummaryRow>
      <SummaryRow label="Stored files" numeric>
        {reply.files}
      </SummaryRow>
      <SummaryRow label={done ? 'Booking links cleared (bookings kept)' : 'Booking links to clear (bookings kept)'} numeric>
        {reply.bookingLinksCleared}
      </SummaryRow>
    </SummaryList>
  );
}

function Bookings({ reply }: { reply: PurgeReply }) {
  const rows = reply.linkedBookings;
  return (
    <section aria-labelledby="purge-bookings-heading" className="flex flex-col gap-2">
      <h3 id="purge-bookings-heading" className="m-0 text-base font-semibold text-ink">
        {PURGE_TEXT.bookingsTitle} ({rows.length})
      </h3>
      {rows.length === 0 ? (
        <p className="m-0 text-quiet">{PURGE_TEXT.bookingsNone}</p>
      ) : (
        <Table label={PURGE_TEXT.bookingsTitle} stackOnMobile>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Deal</TableHead>
              <TableHead scope="col" numeric>
                Booking version
              </TableHead>
              <TableHead scope="col">Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.slice(0, SHOWN).map((b) => (
              <TableRow key={b.bookingVersionId}>
                <TableCell label="Deal">{b.dealReference}</TableCell>
                <TableCell label="Booking version" numeric>
                  {b.versionNo}
                </TableCell>
                <TableCell label="Status">{b.status}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {rows.length > SHOWN ? <p className="m-0 text-sm text-quiet">{rows.length - SHOWN} more not shown. The counts are complete.</p> : null}
    </section>
  );
}

/** Review 1 finding R1-01: what stays because a booking that is not a draft points at it. Nothing here is deleted. */
function Kept({ id, kept }: { id: string; kept: NonNullable<PurgeReply['kept']> }) {
  const rows = kept.bookings;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h3 id={id} className="m-0 text-base font-semibold text-ink">
        {PURGE_TEXT.keptTitle}
      </h3>
      <p className="m-0 text-copy">{PURGE_TEXT.keptNote}</p>
      <SummaryList>
        <SummaryRow label="Quotations kept" numeric>
          {kept.quotations}
        </SummaryRow>
        <SummaryRow label="Quotation versions kept" numeric>
          {kept.quotationVersions}
        </SummaryRow>
        <SummaryRow label="Itineraries kept" numeric>
          {kept.itineraries}
        </SummaryRow>
        <SummaryRow label="Referral drafts kept" numeric>
          {kept.referralDrafts}
        </SummaryRow>
        <SummaryRow label="Stored files kept" numeric>
          {kept.files}
        </SummaryRow>
      </SummaryList>
      {rows.length > 0 ? (
        <Table label={PURGE_TEXT.keptBookingsTitle} stackOnMobile>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Deal</TableHead>
              <TableHead scope="col" numeric>
                Booking version
              </TableHead>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col">{PURGE_TEXT.keptWhy}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.slice(0, SHOWN).map((b) => (
              <TableRow key={b.bookingVersionId}>
                <TableCell label="Deal">{b.dealReference}</TableCell>
                <TableCell label="Booking version" numeric>
                  {b.versionNo}
                </TableCell>
                <TableCell label="Status">{b.status}</TableCell>
                <TableCell label={PURGE_TEXT.keptWhy}>{keptBookingText(b.status)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
      {rows.length > SHOWN ? <p className="m-0 text-sm text-quiet">{rows.length - SHOWN} more not shown. The counts are complete.</p> : null}
    </section>
  );
}

const hasKept = (r: PurgeReply): r is PurgeReply & { kept: NonNullable<PurgeReply['kept']> } =>
  Boolean(r.kept && (r.kept.quotations + r.kept.quotationVersions + r.kept.itineraries + r.kept.referralDrafts + r.kept.files > 0 || r.kept.bookings.length > 0));

function FileList({ id, title, files, empty }: { id: string; title: string; files: readonly StoredObject[]; empty: string }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h3 id={id} className="m-0 text-base font-semibold text-ink">
        {title} ({files.length})
      </h3>
      {files.length === 0 ? (
        <p className="m-0 text-quiet">{empty}</p>
      ) : (
        <ul aria-labelledby={id} className="m-0 flex list-none flex-col gap-1 rounded-control border border-line bg-canvas px-3 py-2 text-sm break-all">
          {files.slice(0, SHOWN).map((f) => (
            <li key={`${f.bucket}/${f.path}`}>
              <span className="font-medium">{f.bucket}</span> / {f.path}
            </li>
          ))}
        </ul>
      )}
      {files.length > SHOWN ? <p className="m-0 text-sm text-quiet">{files.length - SHOWN} more not shown. The counts are complete.</p> : null}
    </section>
  );
}

export function PurgeQuotationsView({ preview, action, initial }: { preview: PurgePreview; action: PurgeAction; initial?: PurgeFormState }) {
  const [state, run] = useActionState(action, initial ?? ({ status: 'idle' } as PurgeFormState));
  const [reason, setReason] = useState(state.values?.reason ?? '');
  const [confirm, setConfirm] = useState(state.values?.confirm ?? '');
  const done = state.status === 'success' ? state.done : undefined;
  const reply = preview.kind === 'ready' ? preview.reply : null;
  return (
    <div className="flex flex-col gap-5">
      <SettingsSectionHeading description={PURGE_TEXT.intro}>{PURGE_TEXT.title}</SettingsSectionHeading>
      {preview.kind === 'error' ? <Notice tone="danger">{PURGE_TEXT.readFailed}</Notice> : null}
      {preview.kind === 'not_installed' ? <Notice tone="warning">{PURGE_TEXT.notInstalled}</Notice> : null}

      {done ? (
        <Card>
          <section aria-labelledby="purge-done-heading">
            <CardHeader>
              <CardTitle id="purge-done-heading">Deleted</CardTitle>
            </CardHeader>
            <CardBody className="flex flex-col gap-4">
              <Notice tone="success" role="status">
                {state.message}
              </Notice>
              {done.reply.retry ? null : <Counts reply={done.reply} done />}
              {!done.reply.retry && hasKept(done.reply) ? <Kept id="purge-kept-done-heading" kept={done.reply.kept} /> : null}
              {done.files.failed.length > 0 ? (
                <>
                  <Notice tone="warning" role="alert" title={PURGE_TEXT.failedFilesTitle}>
                    {PURGE_TEXT.failedFilesNote}
                  </Notice>
                  <FileList id="purge-failed-heading" title={PURGE_TEXT.failedFilesTitle} files={done.files.failed} empty="" />
                </>
              ) : null}
            </CardBody>
          </section>
        </Card>
      ) : null}

      {reply && !done ? (
        <Card>
          <section aria-labelledby="purge-dry-heading">
            <CardHeader>
              <div className="min-w-0">
                <CardTitle id="purge-dry-heading">{PURGE_TEXT.dryRunTitle}</CardTitle>
                {/* R1-10: once the purge has run, the page counts only the stored files still pending. */}
                {reply.completed ? (
                  isNothingToDelete(reply) ? null : <CardDescription>{PURGE_TEXT.retryNote}</CardDescription>
                ) : (
                  <CardDescription>{PURGE_TEXT.dryRunNote}</CardDescription>
                )}
              </div>
            </CardHeader>
            <CardBody className="flex flex-col gap-5">
              {isNothingToDelete(reply) ? (
                <>
                  <Notice tone="success">{reply.completed ? PURGE_TEXT.completedNothing : PURGE_TEXT.nothing}</Notice>
                  {hasKept(reply) ? <Kept id="purge-kept-heading" kept={reply.kept} /> : null}
                </>
              ) : (
                <>
                  {reply.completed ? null : (
                    <>
                      <Counts reply={reply} />
                      <Bookings reply={reply} />
                    </>
                  )}
                  <FileList id="purge-files-heading" title={PURGE_TEXT.filesTitle} files={reply.storageObjects} empty={PURGE_TEXT.filesNone} />
                  {hasKept(reply) ? <Kept id="purge-kept-heading" kept={reply.kept} /> : null}
                  <HandForm
                    action={run}
                    noValidate
                    aria-labelledby="purge-form-heading"
                    className="flex flex-col gap-3 rounded-control border-2 border-status-danger-line bg-status-danger-tint px-3.5 py-3"
                  >
                    <h3 id="purge-form-heading" className="m-0 text-base font-semibold text-ink">
                      {PURGE_TEXT.formTitle}
                    </h3>
                    <div role={state.status === 'error' ? 'alert' : 'status'} aria-live="polite">
                      {state.status === 'error' && state.message ? <Notice tone="danger" role="none">{state.message}</Notice> : null}
                    </div>
                    <p className="m-0 text-copy">{PURGE_TEXT.formNote}</p>
                    <AreaField id="purge-reason" name="reason" label={PURGE_TEXT.reasonLabel} hint={PURGE_TEXT.reasonHint} value={reason} onChange={setReason} rows={2} maxLength={PURGE_REASON_MAX} />
                    <TextField id="purge-confirm" name="confirm" label={PURGE_TEXT.confirmLabel} value={confirm} onChange={setConfirm} maxLength={60} />
                    <div>
                      <PendingButton pendingLabel={PURGE_TEXT.pending} variant="danger" disabled={confirm.trim() !== PURGE_CONFIRM}>
                        {PURGE_TEXT.button}
                      </PendingButton>
                    </div>
                  </HandForm>
                </>
              )}
            </CardBody>
          </section>
        </Card>
      ) : null}
    </div>
  );
}

/** Shown to everyone who is not a Super Admin. */
export function PurgeQuotationsNoAccessView({ secondStep = false }: { secondStep?: boolean }) {
  return (
    <div className="flex flex-col gap-5">
      <SettingsSectionHeading>{PURGE_TEXT.title}</SettingsSectionHeading>
      <Notice tone="restricted">{secondStep ? PURGE_TEXT.noAccessSecondStep : PURGE_TEXT.noAccess}</Notice>
    </div>
  );
}
