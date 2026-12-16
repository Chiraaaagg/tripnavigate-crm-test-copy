-- TripNavigate CRM - Issues batch 2 (PU2), file 1 of 8: per-night split of a
-- hotel quote (item 14).
--
-- Contract: crm-issues-2026-12-12/contract-batch2-purchase.md section 3.1.
--
-- What changes (additive only; no existing row changes):
--   public.purchase_quotes gains seven nullable columns:
--     room_night_paise       rate of one room for one night (whole paise, above 0)
--     extra_bed_night_paise  extra bed rate per night (0 and above; 0 = the hotel charges nothing)
--     no_bed_night_paise     child without a bed, rate per night (0 and above)
--     night_rooms, night_nights, night_extra_beds, night_no_bed
--                            the booking's counts the total was worked out from,
--                            stored so a later booking change never makes an
--                            old quote's split look wrong.
--   Constraints:
--     purchase_quotes_room_night_positive   room rate null or above 0
--     purchase_quotes_extra_night_range     extra bed rate null or 0 and above
--     purchase_quotes_no_bed_night_range    child without bed rate null or 0 and above
--     purchase_quotes_night_split_together  the room rate and the four counts are set together;
--                                           extra bed / no bed rates only with a room rate
--     purchase_quotes_night_counts_range    rooms 1-999, nights 1-366, extra beds 0-20, no bed 0-20
--     purchase_quotes_night_total           quoted_cost_paise equals
--       (room x rooms + extra bed x extra beds + no bed x children without bed) x nights
--       (worked out in numeric, so a hand-made row can never overflow the check).
--   No index (the columns are read only with their quote row).
--
-- Every stored quote keeps null in all seven columns and passes every new
-- constraint (each one holds on null). quoted_cost_paise stays the one figure
-- the lowest rate, final rate, budget, Manager approval, booking request and
-- supplier confirmation read.
--
-- No new refusal tokens here (see 20261217000120).
--
-- Rollback (forward-only): the columns stay (null under the old app); a NEW
-- migration may drop the constraints if ever needed.

begin;
set local lock_timeout = '15s';

alter table public.purchase_quotes
  add column room_night_paise bigint,
  add column extra_bed_night_paise bigint,
  add column no_bed_night_paise bigint,
  add column night_rooms integer,
  add column night_nights integer,
  add column night_extra_beds integer,
  add column night_no_bed integer;

alter table public.purchase_quotes
  add constraint purchase_quotes_room_night_positive
    check (room_night_paise is null or room_night_paise > 0),
  add constraint purchase_quotes_extra_night_range
    check (extra_bed_night_paise is null or extra_bed_night_paise >= 0),
  add constraint purchase_quotes_no_bed_night_range
    check (no_bed_night_paise is null or no_bed_night_paise >= 0),
  add constraint purchase_quotes_night_split_together
    check ((room_night_paise is null) = (night_rooms is null)
           and (room_night_paise is null) = (night_nights is null)
           and (room_night_paise is null) = (night_extra_beds is null)
           and (room_night_paise is null) = (night_no_bed is null)
           and (room_night_paise is not null or (extra_bed_night_paise is null and no_bed_night_paise is null))),
  add constraint purchase_quotes_night_counts_range
    check ((night_rooms is null or night_rooms between 1 and 999)
           and (night_nights is null or night_nights between 1 and 366)
           and (night_extra_beds is null or night_extra_beds between 0 and 20)
           and (night_no_bed is null or night_no_bed between 0 and 20)),
  add constraint purchase_quotes_night_total
    check (room_night_paise is null
           or quoted_cost_paise::numeric = (room_night_paise::numeric * night_rooms
                                            + coalesce(extra_bed_night_paise, 0)::numeric * night_extra_beds
                                            + coalesce(no_bed_night_paise, 0)::numeric * night_no_bed) * night_nights);

comment on column public.purchase_quotes.room_night_paise is
  'PU2: per-night split of a hotel quote; null = a whole-stay amount (every quote before 17 December 2026, and lump-sum quotes after). Rate of one room for one night.';
comment on column public.purchase_quotes.extra_bed_night_paise is
  'PU2: per-night split of a hotel quote; null = a whole-stay amount (every quote before 17 December 2026, and lump-sum quotes after), or not typed. Extra bed rate per night.';
comment on column public.purchase_quotes.no_bed_night_paise is
  'PU2: per-night split of a hotel quote; null = a whole-stay amount (every quote before 17 December 2026, and lump-sum quotes after), or not typed. Child without a bed, rate per night.';
comment on column public.purchase_quotes.night_rooms is
  'PU2: per-night split of a hotel quote; null = a whole-stay amount (every quote before 17 December 2026, and lump-sum quotes after). Rooms the total was worked out from.';
comment on column public.purchase_quotes.night_nights is
  'PU2: per-night split of a hotel quote; null = a whole-stay amount (every quote before 17 December 2026, and lump-sum quotes after). Nights the total was worked out from.';
comment on column public.purchase_quotes.night_extra_beds is
  'PU2: per-night split of a hotel quote; null = a whole-stay amount (every quote before 17 December 2026, and lump-sum quotes after). Extra beds the total was worked out from.';
comment on column public.purchase_quotes.night_no_bed is
  'PU2: per-night split of a hotel quote; null = a whole-stay amount (every quote before 17 December 2026, and lump-sum quotes after). Children without a bed the total was worked out from.';

commit;
