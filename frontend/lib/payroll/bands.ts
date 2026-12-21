/**
 * Salary-band module: pure re-exports plus small CRUD helpers.
 * Pure validation/normalization lives in `lib/stream-validation.ts`.
 */
export {
  PERIOD_SECONDS,
  PERIOD_LABELS,
  PERIOD_DESCRIPTIONS,
  PAY_PERIODS,
  normalizeRateToPeriod,
  validateSalaryBand,
  selectMatchingBand,
  checkSalaryBands,
  describeTypoMagnitude,
  isSubmitBlockedByBands,
  formatBandWarningText,
  toBandAcknowledgement,
  type PayPeriod,
  type SalaryBand,
  type BandCheckInput,
  type BandCheckResult,
  type BandDirection,
  type BandAcknowledgementRecord,
} from "../stream-validation.ts";

import type { SalaryBand } from "../stream-validation.ts";

let bandIdCounter = 0;

/** Creates a stable-enough local id for a new band (no crypto dependency). */
export function createBandId(now = Date.now()): string {
  bandIdCounter += 1;
  return `band-${now.toString(36)}-${bandIdCounter.toString(36)}`;
}

/** Adds or replaces a band by id, preserving insertion order. */
export function upsertBand(bands: SalaryBand[], band: SalaryBand): SalaryBand[] {
  const index = bands.findIndex((item) => item.id === band.id);
  if (index === -1) return [...bands, band];
  const next = bands.slice();
  next[index] = band;
  return next;
}

/** Removes a band by id. */
export function removeBand(bands: SalaryBand[], id: string): SalaryBand[] {
  return bands.filter((item) => item.id !== id);
}
