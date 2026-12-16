import type { DecisionAction } from '@/views/accounts/supplier-forms';
import type { PretourActions } from '@/views/purchase/pretour-card';
import type { PurchaseWorkActions } from '@/views/purchase/work-tab';
import {
  pbAddRateAction,
  pbBookingRequestAction,
  pbChargeAction,
  pbConfirmAction,
  pbDocumentAction,
  pbEmailAction,
  pbPretourDriverAction,
  pbPretourReconfirmAction,
  pbSendChargesAction,
  pbUploadAction,
  pbUseFinalRateAction,
} from './pb-preview-actions';

/** Preview stand-ins for every Work and Files tab action (synthetic answers, no database). */
const act = (a: unknown) => a as DecisionAction;

export const PB_ACTIONS: PurchaseWorkActions = {
  addRate: act(pbAddRateAction),
  useFinalRate: act(pbUseFinalRateAction),
  rateRequest: act(pbEmailAction),
  bookingRequest: act(pbBookingRequestAction),
  cancellationCharge: act(pbChargeAction),
  sendCharges: act(pbSendChargesAction),
  uploadSupplierFile: act(pbUploadAction),
  confirmSupplier: pbConfirmAction,
};

/** PU2: the gallery's fixed sender and reply address (synthetic; the route passes SUPPLIER_EMAIL_FROM and the person's e-mail). */
export const PREVIEW_SENDER_MAILBOX = 'notifications@holidaychacha.com';
export const PREVIEW_REPLY_TO = 'purchase.jodhpur@example.test';

/** PU2 (item 21): the pre-tour card's two actions in the gallery. */
export const PB_PRETOUR_ACTIONS: PretourActions = { reconfirm: act(pbPretourReconfirmAction), saveDriver: act(pbPretourDriverAction) };

export const PB_TRIP_CANCEL_ACTION = act(pbChargeAction);
export const PB_DOCUMENT_ACTION = act(pbDocumentAction);
export const PB_UPLOAD_ACTION = act(pbUploadAction);
