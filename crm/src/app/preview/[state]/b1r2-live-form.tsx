'use client';

import { useState } from 'react';
import { TRAVELLER_SEQ_FIELD } from '@/modules/fulfilment/b11-forms';
import { ID_PROOF_TEXT, type BookTravellerView, type TravellerType } from '@/modules/fulfilment/contracts';
import type { B11Action } from '@/views/b11/shapes';
import { BookingFormScreen } from '@/views/booking-form/booking-form-screen';
import type { BookingFormScreenProps } from '@/views/booking-form/types';

/*
 * LOCAL DESIGN-REVIEW GALLERY ONLY. The booking form with an answer to a
 * passenger save and to "Remove" on an ID file, so the note after a new name
 * can be seen without a database: the list is refreshed a moment after the
 * answer, as the server does it. It reads nothing and writes nothing; the
 * rules themselves are proved on the real test stack
 * (tests/e2e/b1r2-release2.real.e2e.ts).
 */

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const key = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

export function B1r2LiveForm({ acceptedFileIds, ...props }: BookingFormScreenProps & { /** Files of the accepted booking: "Remove" is refused for them. */ acceptedFileIds: string[] }) {
  const [travellers, setTravellers] = useState<BookTravellerView[]>(props.view.travellers);
  const [rowVersion, setRowVersion] = useState(props.view.version?.rowVersion ?? 0);

  const saveTravellers: B11Action = async (_prev, formData) => {
    await wait(60);
    const types = formData.getAll('travellerType').map(String);
    const seqs = formData.getAll(TRAVELLER_SEQ_FIELD).map(String);
    let high = Math.max(0, ...travellers.map((t) => t.seq));
    const next: BookTravellerView[] = [];
    formData.getAll('travellerName').forEach((value, i) => {
      const fullName = String(value).trim();
      if (!fullName) return;
      const old = travellers.find((t) => String(t.seq) === seqs[i]);
      if (old) {
        next.push({ ...old, fullName, idProofs: key(old.fullName) === key(fullName) ? old.idProofs : [] });
        return;
      }
      high += 1;
      next.push({ travellerId: `t${high}`, seq: high, fullName, type: types[i] as TravellerType, ageYears: null, specialNeeds: null, identityRequired: false, identity: null, idProofs: [] });
    });
    setTimeout(() => {
      setTravellers(next);
      setRowVersion((n) => n + 1);
    }, 200);
    return { ok: true, data: { rowVersion: rowVersion + 1, travellers: next.map((t, index) => ({ index, seq: t.seq, fullName: t.fullName, type: t.type })) }, message: 'Saved.' };
  };

  const removeIdProof: B11Action = async (_prev, formData) => {
    await wait(60);
    const fileId = String(formData.get('fileId'));
    if (acceptedFileIds.includes(fileId)) return { ok: false, code: 'traveller_identity_locked', message: ID_PROOF_TEXT.acceptedFileKept };
    setTravellers((list) => list.map((t) => ({ ...t, idProofs: t.idProofs?.filter((p) => p.fileId !== fileId) })));
    return { ok: true, data: { fileId, status: 'removed', rowVersion: 2 }, message: ID_PROOF_TEXT.removed };
  };

  const view = { ...props.view, travellers, version: props.view.version ? { ...props.view.version, rowVersion } : props.view.version };
  return <BookingFormScreen {...props} view={view} actions={{ ...props.actions, saveTravellers, removeIdProof }} />;
}
