import type { BitrixSwitchKey } from '@/modules/access/settings-state';
import type { WorkflowSettingKey } from '@/modules/fulfilment/contracts';

/*
 * Batch 4 Settings wording (copy-catalogue §16.13, DA-250 to DA-264; Mercury
 * 23 October 2026). Plain strings only, no logic. `{x}` = runtime value,
 * filled by the builders in rows.ts and sync-scope.ts.
 */

export const SETTINGS_TEXT = {
  // DA-251
  title: 'Settings',
  // R1: the frame's approval line moved to the Overview (SETTINGS_AREA_LINE.overview in contracts.ts) and into each change dialog.
  frameReadOnly: 'You can view these settings but not change them.',
  // DA-253
  readOnlyLine: 'Changed by the CRM team with the owner’s approval, not here.',
  // DA-254
  lastPerson: 'Last changed on {at} by {name}{switched}.',
  lastSystem: 'Last changed on {at} by a system update (no person recorded){switched}.',
  lastReason: 'Reason: “{reason}”',
  lastNone: 'No change recorded since change tracking started.',
  lastUnknown: 'Last change did not load.',
  // DA-255
  unknownOne: 'This setting is not known, which is not Off. It cannot change until the CRM reads it. Reload the page. If it stays Not known, tell the CRM team.',
  unknownSection: 'These settings are not known. Nothing is assumed on or off. Reload the page. If they stay Not known, tell the CRM team.',
  notInstalled: 'These settings are not in this CRM yet. Nothing is assumed on or off.',
  // DA-256
  changeButton: 'Change {switch}',
  setItTo: 'Set it to',
  itIsOn: 'It is on now.',
  itIsOff: 'It is off now.',
  reasonLabel: 'Why are you changing it?',
  reasonHint: 'Write the owner’s APPROVE here, in 10 to 500 characters. It is saved with your name.',
  reviewButton: 'Review change',
  reviewTitle: 'Review: switch {switch} {state}',
  reviewApproval: 'Changing this in the live CRM needs the owner\'s APPROVE first. Write it in the reason.',
  scopeLine: 'This changes which Deals or Leads are in the CRM for everyone.',
  confirmButton: 'Switch {switch} {state}',
  goBack: 'Back',
  pending: 'Saving…',
  resultChanged: '{switch} is now {state}. Recorded with your name and reason.',
  resultUnchanged: '{switch} was already {state}. Nothing changed.',
  // R1, owner answer D9: the reason may be left empty ("No reason given" is saved); change, person and time stay recorded.
  resultChangedNoReason: '{switch} is now {state}. Recorded with your name and the time, no reason given.',
  recordedWithReason: 'Recorded with your name and reason.',
  recordedNoReason: 'Recorded with your name and the time (no reason given).',
  reasonOptionalLabel: 'Reason',
  reasonOptionalHint: 'Leave empty, or write 10 to 500 characters, such as owner approval. Your name and the time are saved either way.',
  reasonRequiredHint: 'Write the owner’s APPROVE here, in 10 to 500 characters. It is saved with your name.',
  refusedReason: 'Not saved: say why, in 10 to 500 characters.',
  refusedReview: 'Not saved. Review the change first.',
  refusedNotAuthorized: 'Only a Super Admin can change this. Nothing was changed.',
  onlySuperAdmin: 'Only a Super Admin can change this.',
  refusedNotConfigured: 'The Bitrix connection is not set up, so this setting cannot be changed. Nothing was changed.',
  refusedNotInstalled: 'This setting is not installed in this CRM yet. Nothing was changed.',
  // DA-237
  // DA-293
  busy: 'These settings are busy. Try again in a minute.',
  // G-06, G-05
  signedOut: 'You were signed out. Sign in again. What you typed is still here.',
  unknownOutcome: 'Save not confirmed. Reload the page to check before you try again.',
  // DA-258
  visaCounting: 'Counting the visa and passport services waiting…',
  visaCount: 'Switching on now makes {n} Visa and passport {tasks} on {deals} {dealsWord}. Each sold service with no task gets one.',
  visaCountZero: 'Switching on now makes no tasks, as no sold visa or passport service is waiting.',
  visaSkipped: '{skipped} services on removed or lost Deals get no task.',
  visaUncounted: 'Waiting services could not be counted, so this stays off. Reload and try again.',
  visaResult: 'Visa and passport tasks are on. {n} tasks were made.',
  visaResultDiffers: '{n} tasks were made. The review counted {m}, as services changed in between.',
  visaOff: 'Switching off deletes nothing, and tasks already made stay with the desk. New visa and passport services wait without a task.',
  // DA-257 dependency line
  fillNeedsRead: '“Bitrix trip details” is {state}. Nothing is filled until it is on.',
  idProofOpenStops: 'Switching on also closes {n} open automatic stops with your reason.',
  // Features page link to the switches shown on Bitrix connection (lead ruling D3)
  bitrixSwitchesElsewhere: 'Find Bitrix switches and ID proof copies on the Bitrix connection tab.',
} as const;

export interface SwitchWords {
  /** Plain name, also used in APPROVAL NEEDED messages (DA-257). */
  title: string;
  /** Detail paragraph shown next to the decision; absent = the switch's detail in WORKFLOW_SETTING_LABEL / B12_SWITCH_TEXT. */
  detail?: string;
  /** Effect lines in the review step. */
  on: string;
  off: string;
  /** Sync-scope switches (R6, DEC-37): the review adds SETTINGS_TEXT.scopeLine. */
  scope?: true;
}

/**
 * DA-257 / DA-258 / DA-239 / DA-172 / DA-174 / DA-141 per switch. The detail
 * paragraphs of Referral drafts and Read trip facts stay in
 * WORKFLOW_SETTING_LABEL / B12_SWITCH_TEXT (DA-239, DA-174). Declutter (DC6, 3 Dec 2026): Referral drafts has
 * no Features row any more (it is off with Quotations); the prefill switch has its own shorter words here (its
 * title equals WORKFLOW_SETTING_LABEL.prefill_auto_fill.title again since the declutter integration fixes).
 */
export const SWITCH_WORDS: Record<WorkflowSettingKey | BitrixSwitchKey, SwitchWords> = {
  service_items_enabled: {
    title: 'Book now (service list)',
    detail: 'New bookings list each sold service and create one task per service.',
    on: 'New bookings list each sold service and create one task per service.',
    off: 'New bookings use the old single hotel booking. Bookings and tasks already made can still be read.',
  },
  intake_prompt_enabled: {
    title: 'Count of won Deals with no booking (on Home)',
    detail: 'Home shows Sales and Managers how many won Deals have no booking.',
    on: 'Home shows Sales and Managers a count of Deals with no booking. It counts Deals at “Won - Payment Received” and makes nothing.',
    off: 'Hides the count and changes nothing else.',
  },
  visa_passport_tasks_enabled: {
    title: 'Visa and passport tasks',
    detail: 'On gives each sold visa or passport service 1 Visa task. Off keeps those services saved and makes or deletes no task.',
    on: 'Each sold visa or passport service gets 1 Visa and passport task.',
    off: 'Switching off deletes nothing, and tasks already made stay with the desk. New visa and passport services wait without a task.',
  },
  referral_drafts: {
    title: 'Referral drafts',
    on: 'Sales and Managers start quotations and itineraries for customers not in Bitrix. A draft unchanged for 90 days closes and can be reopened, unless its quotation is tied to a Deal. Switching on again restarts the 90 days.',
    off: 'No new referral drafts, and nothing closes on its own. Old drafts and both lists keep working.',
  },
  deals_work_filters: {
    title: 'Deals list filters',
    on: 'Sales and Managers get the filters Needs booking, Drafts, Missing details and Returned on the Deals list, and Home rows open the list with that filter. Needs booking shows only while “Count of won Deals with no booking (on Home)” is on.',
    off: 'Deals list shows only All, Mine and Assigned to you. Home rows open the full list.',
  },
  // Phone search (phone-search-contract.md section 9: ST-1 title, ST-2 on, ST-3 off).
  phone_search: {
    title: 'Search by mobile',
    on: "Staff can find a Deal or Lead by full 10-digit mobile number. They get only records they can open, and the number never shows. Lead numbers are checked in Bitrix, read only. Each person gets 30 searches an hour.",
    off: 'Search works by reference, Bitrix number and Customer and trip only.',
  },
  // Staff walkthrough (redesign leftovers item 3, plan section 5). Words written by the build (W1); not in the approved tour wording.
  staff_walkthrough: {
    title: 'Staff walkthrough',
    on: 'Each person gets a short tour of their screens once. They can skip it and open it again from “Show me around”.',
    off: 'No tour shows and “Show me around” is hidden. Finished and skipped tours stay saved.',
  },
  // Declutter change-over switches (build contract section 1). Words written by the build; the owner approves them
  // with the switch release. Owner decision 4 Dec 2026: released On; Off is not a way back, so no Off line promises
  // the old behaviour.
  package_single_approval: {
    title: 'One package approval',
    detail: 'Purchase books hotels only after Accounts approves the package.',
    on: 'Accounts approves each package once, for every hotel and its billing details. Purchase sends a hotel booking request only after that.',
    off: 'Switching off does not bring back the old screens. Going back needs the previous version of the CRM.',
  },
  payments_tracking: {
    title: 'Payments made tracking',
    detail: 'Purchase, Flight and Visa record their own supplier payments, without payment requests.',
    on: 'Desks record their supplier payments with a proof or payment reference. New supplier payment requests and company funding requests cannot start.',
    off: 'Switching off does not bring back the old screens. Going back needs the previous version of the CRM.',
  },
  receipt_one_person: {
    title: 'One-person payment check',
    detail: 'The Accounts person who records a customer payment also verifies it.',
    on: "One Accounts person may record, verify, reverse and clear a customer payment. A Deal's own Sales person never verifies that Deal's money.",
    off: 'Switching off does not bring back the old screens. Going back needs the previous version of the CRM.',
  },
  // Payment approval (issues batch 3, contract 8.7). Needs payments made tracking and one approval per package On.
  supplier_payment_approval: {
    title: 'Supplier payment approval',
    detail:
      'Purchase asks, the Manager approves, then Accounts pays each supplier. Flight and Visa still record their own payments.',
    on: 'Purchase asks, Manager approves, then Accounts pays and records each supplier payment. Flight and Visa keep recording their own payments.',
    off: 'Each desk records its own payments. Payment requests already waiting or approved still finish.',
  },
  // Issues batch 6 (contract 4 and 10.5): two company-wide switches, Off until the owner approves each. Both need a reason.
  service_prices: {
    title: 'Price per service',
    detail: 'New bookings are priced service by service. Started ones keep the Package price card.',
    on: 'New bookings in Book now are priced service by service. Bookings already started keep the Package price card.',
    off: 'New bookings use the Package price card. Bookings priced per service keep their prices and card.',
  },
  sales_sends_voucher: {
    title: 'Hotel voucher',
    detail: "Purchase makes the voucher ready. The Sales owner sends it once the Deal is fully paid.",
    on: "Purchase uploads the hotel voucher and marks it ready. The Sales owner or Manager sends it by email and WhatsApp once the Deal is fully paid and every payment is verified.",
    off: 'Marking a voucher ready sends it to the customer. A ready voucher not yet sent is sent from the Purchase task.',
  },
  // Declutter (DC6): shorter wording, bookings only (quotations are hidden).
  prefill_auto_fill: {
    title: 'Fill from Bitrix',
    detail: 'Empty fields of new bookings get Bitrix dates and contacts once.',
    on: 'Empty fields of new bookings get Bitrix dates and contact details once. Billing, GSTIN and ID consent are never filled.',
    off: 'Stops filling from Bitrix, and what staff typed stays.',
  },
  bitrix_trip_facts_read: {
    title: 'Bitrix trip details',
    on: 'Reads Bitrix trip details from now on and writes nothing to Bitrix.',
    off: 'Stops reading Bitrix trip details, so new bookings are not filled. Values already in bookings stay.',
  },
  lead_intake_unowned: {
    title: 'Bring in Leads whose Bitrix owner is not a CRM salesperson',
    detail: 'On brings in Leads whose Bitrix owner is not a CRM salesperson. They wait for a Sales owner. Off skips them.',
    on: 'Brings in skipped Leads at the next Bitrix update. This changes which Leads are in the CRM.',
    off: 'New Leads without a CRM Sales owner are skipped again. Leads already in the CRM stay.',
    scope: true,
  },
  bitrix_id_proof_copy: {
    title: 'Copy ID proofs',
    detail: 'Copies each new ID proof to the “Aadhar and Passports” field of the Bitrix Deal. It only adds files. Older proofs are not copied.',
    on: 'This is the only setting that writes to Bitrix.',
    off: 'Sends nothing more to Bitrix, and files already there stay.',
  },
  bitrix_name_read: {
    title: 'Bitrix names',
    detail: 'Shows Bitrix stage, status and source names. Nothing is written to Bitrix.',
    on: 'Shows Bitrix stage, status and source names after the next daily read. Nothing is written to Bitrix.',
    off: 'Screens show the codes again, and stored names are kept.',
  },
  won_only_intake: {
    title: 'Won Deals only',
    detail: 'New Bitrix Deals come in only at “Won - Payment Received”.',
    on: 'New Bitrix Deals come in only at “Won - Payment Received”. Deals already in the CRM stay and keep updating.',
    off: 'New Deals come in from the ticked stages again.',
    scope: true,
  },
};

/** DA-253 / DA-262 / DA-264 read-only rows. */
export const READ_ONLY_WORDS = {
  real_booking: { title: 'Real bookings', unknown: 'Not known' },
  supplier_confirmation: { title: 'Supplier confirmation' },
  pdf_render_online: { title: 'Online PDF maker', line: 'Changed in the hosting settings with the owner’s approval, not here.' },
  finance_mode: { available: 'Available', notAvailable: 'Not available yet', companyAccounts: 'Company accounts are managed in Accounts → Company accounts.' },
} as const;

/** DA-259: which deals come in from Bitrix. */
export const SYNC_SCOPE_TEXT = {
  section: 'Incoming Deals',
  untickWarning: 'Unticking hides its Deals from everyone. Hidden Deals are kept and come back if you tick again.',
  dateLabel: 'Deals created from',
  dateHint: 'Uses the Bitrix creation date, from 00:00 India time. A later date hides older Deals from everyone. An earlier date brings them back.',
  autoSync: 'Automatic updates from Bitrix',
  reviewButton: 'Review changes',
  counting: 'Counting the Deals…',
  reviewTitle: 'Review: incoming Deals',
  pipelinesAdded: 'Pipelines added: {list}',
  pipelinesRemoved: 'Pipelines removed: {list}',
  stagesAdded: 'Stages added: {list}',
  stagesRemoved: 'Stages removed: {list}',
  dateChange: 'Bring in Deals created on or after: changes from {old} to {new}',
  autoSyncChange: 'Automatic updates: switched {state}',
  hides: 'Hides {n} Deals from everyone now.',
  hidesBreakdown: '{beforeSyncDate} before the date · {pipelineNotEligible} in an unticked pipeline · {stageNotEligible} in an unticked stage',
  withCrmWork: '{n} of them have CRM work. Their records are kept and come back with the Deal.',
  bringsBack: 'Brings back {n} hidden Deals.',
  nothing: 'No Deal is hidden or brought back now.',
  recheck: 'Bitrix is checked again for about {n} skipped records. Some may come in at the next update.',
  onlyAutoSync: 'Only automatic updates change. No Deal is hidden or brought back.',
  approval: 'This changes which Deals are in the CRM for everyone. Get the owner\'s APPROVE first and write it in the reason.',
  validFor: 'This review is valid for 10 minutes.',
  confirmHide: 'Save and hide {n} Deals',
  confirm: 'Save settings',
  back: 'Back',
  saved: 'Saved. {hidden} hidden, {broughtBack} brought back.',
  savedNothing: 'Saved. No Deal was hidden or brought back.',
  lastSaved: 'Last saved on {at} by {name}.',
  lastSavedCounts: 'Hid {hidden} and brought back {broughtBack} Deals.',
  refused: {
    preview_required: 'Not saved. Review the change first.',
    preview_used: 'This change was already saved. Reload the page to see it.',
    expired: 'Not saved. The review is older than 10 minutes. Review the change again.',
    settings_changed: 'Not saved. Someone changed these settings after your review. Review the change again.',
    // Lead ruling 23 Oct: back to the review with a fresh preview, so the new numbers are below.
    counts_changed: 'Not saved. The numbers changed after your review. Check the new numbers, then save again.',
    preview_stale: 'Not saved. The review is old. Review the change again.',
    settings_busy: 'Bitrix settings are busy. Try again in a minute.',
    invalid_reason: 'Not saved: say why, in 10 to 500 characters.',
    not_authorized: 'Only staff who manage the Bitrix connection can change this. Nothing was changed.',
    not_configured: 'Bitrix connection is not set up, so these settings cannot change.',
    not_installed: 'Reviewing these changes is not in this CRM yet, so they cannot be saved.',
    invalid_input: 'Check the settings marked below. Nothing was changed.',
    session: 'You were signed out. Sign in again. What you typed is still here.',
    unexpected: 'Save not confirmed. Reload the page to check before you try again.',
  },
  fieldError: {
    categoryIds: 'Choose at least one pipeline.',
    stageIds: 'Choose at least one stage.',
    cutoff: 'The start date must be in the past.',
    syncEnabled: 'Choose whether automatic updates are on.',
    // DA-293
    entryStagePipeline: '“Won Deals only” takes new Deals from a pipeline you unticked. Keep that pipeline ticked, or switch “Won Deals only” off first.',
  },
} as const;

/** DA-261: Company and branches. */
export const COMPANY_TEXT = {
  title: 'Company and branches',
  line: 'Read only, changed only by the CRM team with details Accounts approved.',
  company: 'Company',
  address: 'Registered address',
  pan: 'PAN',
  branch: 'Branch',
  state: 'Status',
  gstin: 'GSTIN',
  pilot: 'Bitrix trial',
  gstinMissing: 'Not given yet, so bill PDFs are blocked.',
  // Declutter (DC6, owner answer 20): bill numbering and title, read only. No "Not a tax invoice" line.
  billNumbers: 'Bill numbers',
  billNumbersValue: 'Deal number, service and count, for example 10101-PKG-INV-1',
  billTitle: 'Bill title',
  billTitleValue: 'Bills are titled Invoice.',
  pilotYes: 'Trial branch',
  pilotNo: '—',
  pilotUnknown: 'Not known',
  notApproved: '{branch} is not in the approved company details yet. Its bill PDFs are blocked.',
  footer: 'To change these, ask the CRM team. Accounts gives the approved details and the owner approves the change.',
  loadFailed: 'Company details did not load. Nothing changed. Reload the page, or tell the CRM team.',
  noPermission: 'Only staff with a Settings right can open this page.',
} as const;

/** Declutter (DC6): the two read-only bill rows under the company details. */
export const COMPANY_BILL_ROWS: ReadonlyArray<{ label: string; value: string }> = [
  { label: COMPANY_TEXT.billNumbers, value: COMPANY_TEXT.billNumbersValue },
  { label: COMPANY_TEXT.billTitle, value: COMPANY_TEXT.billTitleValue },
];

/** DA-252 tab descriptions. */
export const SETTINGS_TAB_DESCRIPTION = {
  people: 'Staff accounts, authenticator reset and extra access to Deals.',
  company: 'Company details on bills and the branches, view only.',
  money: 'Receipt and cash limits, and which payment modes are available.',
  accounts: 'Notices, bill and refund switches, Tally file, Tally mapping and Tally problem owners.',
  bitrix: 'How the CRM reads from Bitrix: status, which Deals and Leads come in, and the Bitrix switches.',
  imports: 'Import hotels, customers and suppliers from a CSV file. Check first, then import.',
  features: 'Switch CRM features on or off for every branch.',
  health: 'Bookings, PDFs, email alerts and Bitrix updates, view only.',
} as const;
