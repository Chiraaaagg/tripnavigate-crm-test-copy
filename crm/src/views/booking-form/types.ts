import type { ReactNode } from 'react';
import type { BitrixRefreshOutcome } from '@/modules/fulfilment/booking-form-contract';
import type { BookingFormVM } from '@/modules/fulfilment/booking-form-vm';
import type { BookingActionResult, SavedTravellersRead } from '@/modules/fulfilment/contracts';
import type { PrefillUiVM } from '@/modules/fulfilment/prefill-contract';
import type { BookLinks } from '../b11/book-screen';
import type { B11Action, BookActions, BookNowView } from '../b11/shapes';
import type { VoiceNoteProps } from './vn-types';
import type { ChangeModeView } from '@/views/booking-changes/types';

/*
 * Props of the booking form screen (lead freeze, 22 October 2026; contract
 * docs/implementation/booking-form-2026-10-22/contract.md). Types only, so
 * client components may import this file.
 */

export type FormStep = 'travellers' | 'stay' | 'finish';
export const FORM_STEPS: readonly FormStep[] = ['travellers', 'stay', 'finish'];

/** The existing Book now actions plus the commands added for the booking form. */
export interface BookingFormActions extends BookActions {
  /** booking_service_save: item facts, estimate, budget and participation in one transaction. */
  saveService: B11Action;
  /** Flight screenshot (service_item_file_begin/finish). */
  uploadServiceFile: B11Action;
  removeServiceFile: B11Action;
  /** booking_prices_save (four per-person lines). */
  savePrices: B11Action;
  /** Extended booking_billing_propose. */
  saveBillTo: B11Action;
  /**
   * Book now v2 (build-plan.md §5.1). Optional in this type until the server
   * wiring (book-actions.ts, Agent B / C) lands; the screen hides the matching
   * control while one is absent.
   * booking_flight_fares_save. FormData: dealId, versionId, rowVersion, requestId,
   * fareAdultTotalRupees, fareChildTotalRupees, fareInfantTotalRupees.
   */
  saveFlightFares?: B11Action;
  /** booking_flight_returns_add. FormData: dealId, versionId, rowVersion, requestId. */
  addReturnFlights?: B11Action;
  /** "Refresh from Bitrix now": reads this one Deal from Bitrix at once (never writes to Bitrix). */
  refreshFromBitrix?: (dealId: string) => Promise<BookingActionResult<{ outcome: BitrixRefreshOutcome; readAt: string | null; retryAfterSeconds?: number }>>;
  /**
   * Booking reliability B1-4 (readBookingTravellersAction, S4): reads the saved
   * passengers (number, name, type) and the draft row version under the
   * viewer's own session. Writes nothing. Absent until the server wiring lands;
   * the passengers card then treats a lost answer as "could not check".
   */
  readTravellers?: (dealId: string) => Promise<BookingActionResult<SavedTravellersRead>>;
  /**
   * Batch 4 (BN3, contract 3.5): "Attach proof" and "Remove" on a reported
   * payment. FormData: dealId, claimId, requestId, claimProofFile (attach);
   * dealId, proofId (remove). Optional: where absent, proofs show as links only.
   */
  attachClaimProof?: B11Action;
  removeClaimProof?: B11Action;
}

export interface BookingFormScreenProps {
  /** Terra's view model (booking-form-vm.ts): BookingFormCore plus the routed checklist. */
  vm: BookingFormVM;
  view: BookNowView;
  actions: BookingFormActions;
  links: BookLinks;
  prefillUi?: PrefillUiVM | null;
  ownerText?: string | null;
  /** Voice-note batch extras (Deal trip facts, stored hotel and customer search); absent = today's screen. */
  vn?: VoiceNoteProps;
  /** Accounts phase 3: the open draft is the change version of this approved request (marks and read-only rows). */
  changeMode?: ChangeModeView | null;
  /** Accounts phase 3 (contract 5.3 A1, screen 15.1): the Deal's customer language and WhatsApp card, shown on the customer step. */
  messagePrefsCard?: ReactNode;
}

/**
 * What BookingFormHost (B1-3) adds to the screen: the last refresh failed and
 * the form shows the last good load, with "Refresh again".
 */
export interface BookingFormHostExtras {
  refreshFailed?: boolean;
  onRefreshAgain?: () => void;
  refreshing?: boolean;
}
