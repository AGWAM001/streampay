/**
 * Terms snapshots for saved cash-out preferences (issue #846).
 *
 * A saved preference pins an anchor + asset. Anchors can change fees and
 * min/max limits silently, so we snapshot the terms at save time and diff
 * them against the anchor's current terms whenever the cash-out view loads.
 *
 * Everything here is pure and anchor-agnostic. Alerts are advisory only: they
 * never block a cash-out, and the live quote at confirmation stays
 * authoritative. Only public anchor terms are stored; no fiat or KYC data.
 */

/** Typical amount assumed for preferences saved without one (asset units). */
export const DEFAULT_TYPICAL_AMOUNT = 100;

/**
 * A fee increase alerts only when the effective fee at the typical amount
 * rises by at least BOTH thresholds. The relative floor ignores rounding
 * noise on large fees; the absolute floor ignores noise on tiny fees.
 */
export const FEE_INCREASE_RELATIVE_THRESHOLD = 0.1; // +10 %
export const FEE_INCREASE_ABSOLUTE_THRESHOLD = 0.01; // asset units

/** Anchor-reported terms for one asset (SEP-24 `/info` withdraw shape). */
export interface AnchorTerms {
  /** Flat fee in asset units. */
  feeFixed: number;
  /** Percentage fee, e.g. 0.5 means 0.5 %. */
  feePercent: number;
  minAmount: number | null;
  maxAmount: number | null;
}

export interface TermsSnapshot extends AnchorTerms {
  anchorId: string;
  asset: string;
  /** Unix milliseconds when the snapshot was taken or last acknowledged. */
  takenAt: number;
}

export interface CashOutPreference {
  id: string;
  anchorId: string;
  asset: string;
  /** Base URL of the anchor's SEP-24 transfer server (public info only). */
  transferServer: string;
  /** The user's usual cash-out size in asset units. */
  typicalAmount: number;
  createdAt: number;
  /** Absent on preferences saved before snapshots existed; see migration. */
  snapshot?: TermsSnapshot;
}

/** Outcome of re-reading the anchor's current terms. */
export type TermsLookup =
  | { status: "ok"; terms: AnchorTerms }
  | { status: "unavailable" }
  | { status: "delisted" };

export type FeeShape = "none" | "fixed" | "percent" | "mixed";

export type TermsAlert =
  | { kind: "fee-increase"; oldFee: number; newFee: number }
  | { kind: "max-below-typical"; oldMax: number | null; newMax: number }
  | { kind: "min-above-typical"; oldMin: number | null; newMin: number };

export interface TermsDiff {
  alerts: TermsAlert[];
  /** Fixed <-> percent representation changed; compare effective fees. */
  representationChanged: boolean;
}

export type PreferenceCheck =
  /** Nothing to report. */
  | { status: "ok" }
  /** Legacy preference: record `snapshot` silently, no alert. */
  | { status: "migrate"; snapshot: AnchorTerms }
  | { status: "changed"; diff: TermsDiff; current: AnchorTerms }
  /** Anchor unreachable: keep the snapshot, do not claim terms changed. */
  | { status: "unverified" }
  | { status: "delisted" };

export function feeShape(t: Pick<AnchorTerms, "feeFixed" | "feePercent">): FeeShape {
  const fixed = t.feeFixed > 0;
  const percent = t.feePercent > 0;
  if (fixed && percent) return "mixed";
  if (fixed) return "fixed";
  if (percent) return "percent";
  return "none";
}

/** Fee the user would actually pay on `amount`, in asset units. */
export function effectiveFee(t: AnchorTerms, amount: number): number {
  return t.feeFixed + (t.feePercent / 100) * amount;
}

export function diffTerms(
  snapshot: AnchorTerms,
  current: AnchorTerms,
  typicalAmount: number
): TermsDiff {
  const alerts: TermsAlert[] = [];

  const oldFee = effectiveFee(snapshot, typicalAmount);
  const newFee = effectiveFee(current, typicalAmount);
  const rise = newFee - oldFee;
  if (
    rise >= FEE_INCREASE_ABSOLUTE_THRESHOLD &&
    rise >= oldFee * FEE_INCREASE_RELATIVE_THRESHOLD
  ) {
    alerts.push({ kind: "fee-increase", oldFee, newFee });
  }

  const maxChanged = snapshot.maxAmount !== current.maxAmount;
  if (
    maxChanged &&
    current.maxAmount !== null &&
    current.maxAmount < typicalAmount &&
    (snapshot.maxAmount === null || snapshot.maxAmount >= typicalAmount)
  ) {
    alerts.push({
      kind: "max-below-typical",
      oldMax: snapshot.maxAmount,
      newMax: current.maxAmount,
    });
  }

  const minChanged = snapshot.minAmount !== current.minAmount;
  if (
    minChanged &&
    current.minAmount !== null &&
    current.minAmount > typicalAmount &&
    (snapshot.minAmount === null || snapshot.minAmount <= typicalAmount)
  ) {
    alerts.push({
      kind: "min-above-typical",
      oldMin: snapshot.minAmount,
      newMin: current.minAmount,
    });
  }

  return {
    alerts,
    representationChanged: feeShape(snapshot) !== feeShape(current),
  };
}

/** Decides what the cash-out view should show for one preference. */
export function checkPreference(
  pref: CashOutPreference,
  lookup: TermsLookup
): PreferenceCheck {
  if (lookup.status === "unavailable") return { status: "unverified" };
  if (lookup.status === "delisted") return { status: "delisted" };
  if (!pref.snapshot) return { status: "migrate", snapshot: lookup.terms };
  const diff = diffTerms(pref.snapshot, lookup.terms, pref.typicalAmount);
  return diff.alerts.length === 0
    ? { status: "ok" }
    : { status: "changed", diff, current: lookup.terms };
}

export function takeSnapshot(
  pref: Pick<CashOutPreference, "anchorId" | "asset">,
  terms: AnchorTerms,
  now: number
): TermsSnapshot {
  return {
    anchorId: pref.anchorId,
    asset: pref.asset,
    feeFixed: terms.feeFixed,
    feePercent: terms.feePercent,
    minAmount: terms.minAmount,
    maxAmount: terms.maxAmount,
    takenAt: now,
  };
}

/** Acknowledging replaces the snapshot, so the same terms never re-alert. */
export function acknowledgeTerms(
  pref: CashOutPreference,
  terms: AnchorTerms,
  now: number
): CashOutPreference {
  return { ...pref, snapshot: takeSnapshot(pref, terms, now) };
}

/** Compact decimal for display: up to 7 places, trailing zeros trimmed. */
export function formatTermAmount(value: number | null): string {
  if (value === null) return "no limit";
  return String(Number(value.toFixed(7)));
}
