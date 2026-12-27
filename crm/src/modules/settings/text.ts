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
  lastUnknown: 'Last change: could not be read.',
  // DA-255
  unknownOne: 'The CRM could not read this setting, so it shows as Unknown. Unknown is not Off. It cannot be changed until the CRM can read it. Reload the page; if it stays Unknown, tell the CRM team.',
  unknownSection: 'The CRM could not read these settings, so every switch here shows as Unknown. Nothing is assumed on or off. Reload the page; if it stays Unknown, tell the CRM team.',
  notInstalled: 'These settings are not installed in this CRM yet. Nothing is assumed on or off.',
  // DA-256
  changeButton: 'Change {switch}',
  setItTo: 'Set it to',
  itIsOn: 'It is on now.',
  itIsOff: 'It is off now.',
  reasonLabel: 'Why are you changing it?',
  reasonHint: '10 to 500 characters, saved with your name. Write the owner’s APPROVE here.',
  reviewButton: 'Review change',
  reviewTitle: 'Review: turn {switch} {state}',
  reviewApproval: 'Changing this in the live CRM needs the owner’s APPROVE first. Write it in the reason.',
  scopeLine: 'This changes which deals or leads are in the CRM for everyone.',
  confirmButton: 'Turn {switch} {state}',
  goBack: 'Go back',
  pending: 'Saving…',
  resultChanged: '{switch} is now {state}. Recorded with your name and reason.',
  resultUnchanged: '{switch} was already {state}. Nothing changed.',
  // R1, owner answer D9: the reason may be left empty ("No reason given" is saved); change, person and time stay recorded.
  resultChangedNoReason: '{switch} is now {state}. Recorded with your name and the time (no reason given).',
  recordedWithReason: 'Recorded with your name and reason.',
  recordedNoReason: 'Recorded with your name and the time (no reason given).',
  reasonOptionalLabel: 'Reason',
  reasonOptionalHint: 'Leave it empty, or write 10 to 500 characters. The change, your name and the time are kept either way. If the owner approved it, write that here.',
  reasonRequiredHint: '10 to 500 characters, saved with your name. Write the owner’s APPROVE here.',
  refusedReason: 'Not saved: say why, in 10 to 500 characters.',
  refusedReview: 'Not saved: review the change first. Nothing was changed.',
  refusedNotAuthorized: 'Only a Super Admin can change this. Nothing was changed.',
  onlySuperAdmin: 'Only a Super Admin can change this.',
  refusedNotConfigured: 'The Bitrix connection is not set up, so this setting cannot be changed. Nothing was changed.',
  refusedNotInstalled: 'This setting is not installed in this CRM yet. Nothing was changed.',
  // DA-237
  // DA-293
  busy: 'These settings are busy right now. Nothing was changed. Try again in a minute.',
  // G-06, G-05
  signedOut: 'You were signed out. Sign in again; what you typed is still on this page.',
  unknownOutcome: 'We could not confirm this was saved. Reload the page to check before you try again. Your typed details are still here.',
  // DA-258
  visaCounting: 'Counting the visa and passport services waiting…',
  visaCount: 'Switching on now creates {n} Visa and passport {tasks} on {deals} {dealsWord}, one for each sold service that has no task yet.',
  visaCountZero: 'Switching on now creates no tasks: no sold visa or passport service is waiting.',
  visaSkipped: '{skipped} services on removed or lost deals get no task.',
  visaUncounted: 'The CRM could not count the waiting services, so this cannot be switched on now. Nothing was changed. Reload the page to try again.',
  visaResult: 'Visa and passport tasks are on. {n} tasks were created.',
  visaResultDiffers: '{n} tasks were created ({m} were counted in the review; services changed in between).',
  visaOff: 'Switching off creates and deletes nothing. Tasks already made stay with the desk. New visa and passport services wait without a task.',
  // DA-257 dependency line
  fillNeedsRead: '“Read trip facts from Bitrix” is {state}, so nothing is filled until it is on.',
  idProofOpenStops: 'Switching on also closes {n} open automatic stops with your reason.',
  // Features page link to the switches shown on Bitrix connection (lead ruling D3)
  bitrixSwitchesElsewhere: 'The Bitrix switches, ID-proof copies and “Bring in deals only when won” are on the Bitrix connection tab.',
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
    detail: 'New bookings list each sold service; submitting creates one task per service.',
    on: 'New bookings list each sold service; submitting creates one task per service.',
    off: 'New bookings use the older single hotel booking. Bookings and tasks already made stay readable.',
  },
  intake_prompt_enabled: {
    title: 'Count of won deals with no booking (on Home)',
    detail: 'Sales and branch Managers see on Home how many deals reached “Won - Payment Received” in Bitrix but have no booking yet. Count only; nothing is created.',
    on: 'Sales and branch Managers see on Home how many deals reached “Won - Payment Received” in Bitrix but have no booking yet. Count only; nothing is created.',
    off: 'The count is hidden. Nothing else changes.',
  },
  visa_passport_tasks_enabled: {
    title: 'Visa and passport tasks',
    detail: 'On: each sold visa or passport service gets one task for the Visa and passport desk. Off: those services are saved and wait; no task is created or deleted.',
    on: 'Each sold visa or passport service gets one task for the Visa and passport desk.',
    off: 'Switching off creates and deletes nothing. Tasks already made stay with the desk. New visa and passport services wait without a task.',
  },
  referral_drafts: {
    title: 'Referral drafts',
    on: 'Sales and branch Managers can start quotations and itineraries for customers not in Bitrix yet. A draft with no changes for 90 days (India time) closes on its own, unless a quotation from it is already tied to a deal; it stays readable and can be reopened. Turning it on again starts the 90 days again for every open draft.',
    off: 'No new referral drafts, and nothing closes on its own; existing drafts keep working (change, link, close, reopen). The Quotations and Itineraries lists work either way.',
  },
  deals_work_filters: {
    title: 'Work filters on the Deals list',
    on: 'Sales and branch Managers see the filters Needs booking, Drafts, Missing details and Returned on the Deals list, and the Home rows for those numbers open the list with that filter. Needs booking shows only while “Count of won deals with no booking (on Home)” is on.',
    off: 'The Deals list shows All, Mine and Assigned to you as before, and the Home rows open the full list. Nothing else changes.',
  },
  // Phone search (phone-search-contract.md section 9: ST-1 title, ST-2 on, ST-3 off).
  phone_search: {
    title: 'Search by mobile number',
    on: "Everyone can find a Deal or Lead by typing a customer's full 10-digit mobile number. A person only gets records they can already open, and the number is never shown. Lead numbers are checked in Bitrix at search time (read only). Each person can make 30 such searches an hour. Searches are counted, never the number.",
    off: 'Search works by reference, Bitrix number and Customer and trip only, as before.',
  },
  // Staff walkthrough (redesign leftovers item 3, plan section 5). Words written by the build (W1); not in the approved tour wording.
  staff_walkthrough: {
    title: 'Staff walkthrough',
    on: 'Each person sees a short tour of their own screens by itself, once: the shared tour on Home and one tour per role on that role’s main page. It can be skipped at any step and opened again from “Show me around” in the account menu. A tour closed by clicking elsewhere is offered once more at the next sign-in. The CRM keeps only whether each person finished, skipped or put off each tour.',
    off: 'No tour shows and “Show me around” is hidden. What each person finished or skipped is kept for when it is turned on again. Nothing else changes.',
  },
  // Declutter change-over switches (build contract section 1). Words written by the build; the owner approves them
  // with the switch release. Owner decision 4 Dec 2026: released On; Off is not a way back, so no Off line promises
  // the old behaviour.
  package_single_approval: {
    title: 'One approval per package',
    detail: 'Accounts approves each package once, and Purchase books its hotels only after that approval.',
    on: 'Accounts approves each package once. That approval is the go-ahead for every hotel of the package and also marks its billing details as checked; Purchase sends a hotel booking request only after it.',
    off: 'Off is not a way back after this release. Turning it Off does not bring back the old screens; going back means deploying the previous version.',
  },
  payments_tracking: {
    title: 'Payments made tracking',
    detail: 'Purchase, Flight and Visa record the supplier payments they make, instead of raising payment requests.',
    on: 'Purchase, Flight and Visa record the payments they make to suppliers, each with a proof file or a payment reference. New supplier payment requests and company funding requests can no longer be started.',
    off: 'Off is not a way back after this release. Turning it Off does not bring back the old screens; going back means deploying the previous version.',
  },
  receipt_one_person: {
    title: 'One-person payment check',
    detail: 'The Accounts person who records a customer payment also checks it. No second Accounts person is needed.',
    on: "The Accounts person who records a customer payment may also check it, reverse it and mark its cheque cleared. The Deal's own Sales person never checks that Deal's money.",
    off: 'Off is not a way back after this release. Turning it Off does not bring back the old screens; going back means deploying the previous version.',
  },
  // Payment approval (issues batch 3, contract 8.7). Needs payments made tracking and one approval per package On.
  supplier_payment_approval: {
    title: 'Supplier payment approval',
    detail:
      'Purchase asks for each supplier payment, the branch Manager approves it, then Accounts pays and records it. Flight and Visa keep recording their own payments. Off: each desk records its own payments.',
    on: 'Purchase asks for each supplier payment, the branch Manager approves it, then Accounts pays and records it. Flight and Visa keep recording their own payments.',
    off: 'Each desk records its own payments. Payment requests already waiting or approved still finish.',
  },
  // Issues batch 6 (contract 4 and 10.5): two company-wide switches, Off until the owner approves each. Both need a reason.
  service_prices: {
    title: 'Price per service',
    detail: 'New bookings are priced service by service. Bookings already started keep the Package price card.',
    on: 'New bookings started in Book now are priced service by service: each service gets a markup and, where known, its cost, and the Deal total is their sum less any discount. Bookings already started keep the Package price card.',
    off: 'New bookings use the Package price card. Bookings already priced service by service keep their prices and their card.',
  },
  sales_sends_voucher: {
    title: 'Sales sends hotel voucher',
    detail: "Purchase makes the voucher available; the Deal's Sales person sends it when the Deal is fully paid.",
    on: "Purchase uploads the hotel's voucher and marks it ready. The Deal's Sales person or the branch Manager sends it to the customer by e-mail and WhatsApp once the Deal is fully paid and every payment is checked.",
    off: 'Marking a voucher ready sends it to the customer, as before. A voucher marked ready while this was on and not sent yet is sent from the Purchase task.',
  },
  // Declutter (DC6): shorter wording, bookings only (quotations are hidden).
  prefill_auto_fill: {
    title: 'Fill new bookings from Bitrix',
    detail: 'Empty fields of new bookings get the Bitrix dates and contact details once.',
    on: 'Empty fields of new bookings get the Bitrix dates and contact details once, marked “From Bitrix”. Billing, GSTIN and ID consent are never filled.',
    off: 'Nothing is filled from Bitrix any more. What staff typed stays.',
  },
  bitrix_trip_facts_read: {
    title: 'Read trip facts from Bitrix',
    on: 'Reads Bitrix trip facts from now on. Nothing is written to Bitrix.',
    off: 'Stops reading Bitrix trip facts. “Fill new bookings from Bitrix” then fills nothing. Values already in bookings stay.',
  },
  lead_intake_unowned: {
    title: 'Bring in leads whose Bitrix owner is not a CRM salesperson',
    detail: 'Leads whose Bitrix owner is not a CRM salesperson come into the CRM and wait for an owner. Off: they are skipped.',
    on: 'Brings in the leads skipped so far at the next Bitrix update. This changes which leads are in the CRM.',
    off: 'New leads without a CRM salesperson are skipped again. Leads already in the CRM stay.',
    scope: true,
  },
  bitrix_id_proof_copy: {
    title: 'Copy ID proofs to the Bitrix deal',
    detail: 'Adds each ID proof stored from now on to the “Aadhar and Passports” field of the linked Bitrix deal. It only adds files; it never deletes or replaces files in Bitrix. Proofs stored earlier are not copied.',
    on: 'This is the only setting that writes to Bitrix.',
    off: 'Nothing more is sent to Bitrix. Files already there stay.',
  },
  bitrix_name_read: {
    title: 'Bitrix names',
    detail: 'Shows Bitrix stage, status and source names. Read-only; nothing is written to Bitrix.',
    on: 'Shows Bitrix stage, status and source names after the next daily read. Nothing is written to Bitrix.',
    off: 'Screens show the codes again; stored names are kept.',
  },
  won_only_intake: {
    title: 'Bring in deals only when won',
    detail: 'New Bitrix deals come into the CRM only when they reach “Won - Payment Received”. Deals already in the CRM stay and keep updating.',
    on: 'New Bitrix deals come into the CRM only when they reach “Won - Payment Received”. Deals already in the CRM stay and keep updating.',
    off: 'New deals come in from the ticked stages again.',
    scope: true,
  },
};

/** DA-253 / DA-262 / DA-264 read-only rows. */
export const READ_ONLY_WORDS = {
  real_booking: { title: 'Real bookings', unknown: 'Unknown' },
  supplier_confirmation: { title: 'Supplier confirmation' },
  pdf_render_online: { title: 'Online PDF maker', line: 'Changed in the hosting settings with the owner’s approval, not here.' },
  finance_mode: { available: 'Available', notAvailable: 'Not available yet', companyAccounts: 'Company accounts are managed in Accounts → Company accounts.' },
} as const;

/** DA-259: which deals come in from Bitrix. */
export const SYNC_SCOPE_TEXT = {
  section: 'Which deals come in from Bitrix',
  untickWarning: 'Unticking a stage or pipeline hides its deals from everyone in the CRM. Hidden deals are kept and come back if you tick it again.',
  dateLabel: 'Bring in deals created on or after',
  dateHint: 'Uses the Bitrix creation date, from 00:00 India time. Moving this date later hides older deals from everyone; moving it earlier brings them back.',
  autoSync: 'Automatic updates from Bitrix',
  reviewButton: 'Review changes',
  counting: 'Counting the deals…',
  reviewTitle: 'Review: which deals come in from Bitrix',
  pipelinesAdded: 'Pipelines added: {list}',
  pipelinesRemoved: 'Pipelines removed: {list}',
  stagesAdded: 'Stages added: {list}',
  stagesRemoved: 'Stages removed: {list}',
  dateChange: 'Bring in deals created on or after: changes from {old} to {new}',
  autoSyncChange: 'Automatic updates: switched {state}',
  hides: 'Hides {n} deals from everyone now.',
  hidesBreakdown: '{beforeSyncDate} created before the date · {pipelineNotEligible} in a pipeline no longer ticked · {stageNotEligible} in a stage no longer ticked',
  withCrmWork: '{n} of them have CRM work (a booking, task, payment record or document). Their records are kept and come back with the deal.',
  bringsBack: 'Brings back {n} hidden deals.',
  nothing: 'No deal is hidden or brought back now.',
  recheck: 'Bitrix is checked again for {n} skipped records. Some may come in at the next update; this number is not exact.',
  onlyAutoSync: 'Only automatic updates change. No deal is hidden or brought back.',
  approval: 'This changes which deals are in the CRM for everyone. Get the owner’s APPROVE first and write it in the reason.',
  validFor: 'This review is valid for 10 minutes.',
  confirmHide: 'Save and hide {n} deals',
  confirm: 'Save settings',
  back: 'Go back and change',
  saved: 'Saved. {hidden} deals hidden and {broughtBack} brought back. Recorded with your name and reason.',
  savedNothing: 'Saved. No deal was hidden or brought back.',
  lastSaved: 'Last saved on {at} by {name}.',
  lastSavedCounts: 'Hid {hidden} and brought back {broughtBack} deals.',
  refused: {
    preview_required: 'Not saved: review the change first. Nothing was changed.',
    preview_used: 'This change was already saved. Reload the page to see it.',
    expired: 'Not saved: the review is older than 10 minutes. Review the change again.',
    settings_changed: 'Not saved: someone changed these settings after your review. Review the change again.',
    // Lead ruling 23 Oct: back to the review with a fresh preview, so the new numbers are below.
    counts_changed: 'Not saved: the numbers changed after your review. Check the new numbers below and confirm again.',
    preview_stale: 'Not saved: the review is out of date. Review the change again.',
    settings_busy: 'The Bitrix settings are busy right now. Nothing was changed. Try again in a minute.',
    invalid_reason: 'Not saved: say why, in 10 to 500 characters.',
    not_authorized: 'Only staff who manage the Bitrix connection can change this. Nothing was changed.',
    not_configured: 'The Bitrix connection is not set up, so these settings cannot be changed. Nothing was changed.',
    not_installed: 'Reviewing these changes is not installed in this CRM yet, so they cannot be saved now. Nothing was changed.',
    invalid_input: 'Check the settings marked below. Nothing was changed.',
    session: 'You were signed out. Sign in again; what you typed is still on this page.',
    unexpected: 'We could not confirm this was saved. Reload the page to check before you try again. Your typed details are still here.',
  },
  fieldError: {
    categoryIds: 'Choose at least one pipeline.',
    stageIds: 'Choose at least one stage.',
    cutoff: 'The start date must be in the past.',
    syncEnabled: 'Choose whether automatic updates are on.',
    // DA-293
    entryStagePipeline: '“Bring in deals only when won” takes new deals from a stage in a pipeline you unticked. Keep that pipeline ticked, or switch it off first.',
  },
} as const;

/** DA-261: Company and branches. */
export const COMPANY_TEXT = {
  title: 'Company and branches',
  line: 'Read only: these details change only through a reviewed update by the CRM team, using the details Accounts approved.',
  company: 'Company',
  address: 'Registered address',
  pan: 'PAN',
  branch: 'Branch',
  state: 'State',
  gstin: 'GSTIN',
  pilot: 'Bitrix pilot',
  gstinMissing: 'Not given yet. Bill PDFs are blocked.',
  // Declutter (DC6, owner answer 20): bill numbering and title, read only. No "Not a tax invoice" line.
  billNumbers: 'Bill numbers',
  billNumbersValue: 'Deal number, service and count, for example 10101-PKG-INV-1',
  billTitle: 'Bill title',
  billTitleValue: 'Bills are titled Invoice.',
  pilotYes: 'Pilot branch',
  pilotNo: '—',
  pilotUnknown: 'Not known (could not be read)',
  notApproved: '{branch} is not in the approved company details yet. Its bill PDFs are blocked.',
  footer: 'To change these details, ask the CRM team. Accounts gives the approved details and the owner approves the change.',
  loadFailed: 'Company details did not load. Nothing was changed. Reload the page. If it keeps happening, tell the CRM team.',
  noPermission: 'Only staff with a Settings right can open this page.',
} as const;

/** Declutter (DC6): the two read-only bill rows under the company details. */
export const COMPANY_BILL_ROWS: ReadonlyArray<{ label: string; value: string }> = [
  { label: COMPANY_TEXT.billNumbers, value: COMPANY_TEXT.billNumbersValue },
  { label: COMPANY_TEXT.billTitle, value: COMPANY_TEXT.billTitleValue },
];

/** DA-252 tab descriptions. */
export const SETTINGS_TAB_DESCRIPTION = {
  people: 'Staff accounts, sign-in recovery and extra access to deals.',
  company: 'Company details printed on bills, and the branches. Read only.',
  money: 'Receipt and cash limits, and which payment modes are available.',
  accounts: 'Staff notices, customer documents and refunds switches, Tally export, Tally ledger mapping and who owns Tally exceptions.',
  bitrix: 'How the CRM reads from Bitrix: status, which deals and leads come in, and the Bitrix switches.',
  imports: 'Hotels, customers and suppliers from a CSV file: check first, then import.',
  features: 'Switch CRM features on or off for every branch.',
  health: 'Bookings, PDFs, email alerts and Bitrix updates at a glance. Read only.',
} as const;
