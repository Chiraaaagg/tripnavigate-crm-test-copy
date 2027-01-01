/**
 * Batch 4 (BN3, owner issue 05): one case table for the car estimate, read by
 * the unit test (carRateDays and carEstimatePaise in booking-form-model.ts)
 * and by the database test (authz.bf2_estimate_total through
 * booking_service_save), so the app sum and the database sum are checked on
 * the same inputs. Synthetic values only.
 */

export interface CarCostCase {
  name: string;
  /** Transfer facts that decide the days (carKind, dates, rateBasis). */
  facts: { carKind: 'full_trip' | 'airport_pickup'; date: string; endDate?: string; rateBasis?: 'trip' | 'day' | null };
  quantity: number;
  vehicleRatePaise: string;
  /** Days the rate is charged for (1 for a whole-trip rate). */
  days: number;
  /** vehicles × rate × days, in paise. */
  totalPaise: string;
}

export const CAR_COST_CASES: readonly CarCostCase[] = [
  { name: 'Full trip saved before, no basis (whole trip)', facts: { carKind: 'full_trip', date: '2026-12-10', endDate: '2026-12-14' }, quantity: 2, vehicleRatePaise: '350000', days: 1, totalPaise: '700000' },
  { name: 'Full trip, basis null (whole trip)', facts: { carKind: 'full_trip', date: '2026-12-10', endDate: '2026-12-14', rateBasis: null }, quantity: 2, vehicleRatePaise: '350000', days: 1, totalPaise: '700000' },
  { name: "Full trip, basis 'trip'", facts: { carKind: 'full_trip', date: '2026-12-10', endDate: '2026-12-14', rateBasis: 'trip' }, quantity: 2, vehicleRatePaise: '350000', days: 1, totalPaise: '700000' },
  { name: 'Full trip per day, 10 to 14 December = 5 days', facts: { carKind: 'full_trip', date: '2026-12-10', endDate: '2026-12-14', rateBasis: 'day' }, quantity: 2, vehicleRatePaise: '350000', days: 5, totalPaise: '3500000' },
  { name: 'Full trip per day, same day = 1 day', facts: { carKind: 'full_trip', date: '2026-12-10', endDate: '2026-12-10', rateBasis: 'day' }, quantity: 1, vehicleRatePaise: '250000', days: 1, totalPaise: '250000' },
  { name: 'Full trip per day across a month end, 30 December to 2 January = 4 days', facts: { carKind: 'full_trip', date: '2026-12-30', endDate: '2027-01-02', rateBasis: 'day' }, quantity: 3, vehicleRatePaise: '199950', days: 4, totalPaise: '2399400' },
  { name: 'Airport pickup (no basis)', facts: { carKind: 'airport_pickup', date: '2026-12-10' }, quantity: 1, vehicleRatePaise: '150000', days: 1, totalPaise: '150000' },
];
