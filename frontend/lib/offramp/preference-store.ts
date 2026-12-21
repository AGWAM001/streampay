/**
 * localStorage persistence for saved cash-out preferences, following the
 * `lib/storage.ts` pattern (network-scoped key, tolerant of unavailable or
 * corrupt storage). Stores public anchor terms only: no fiat or KYC data.
 */
import { NETWORK_LABEL } from "../storage";
import {
  DEFAULT_TYPICAL_AMOUNT,
  type AnchorTerms,
  type CashOutPreference,
  type TermsSnapshot,
  takeSnapshot,
} from "./preference-terms";

const KEY = `streampay:${NETWORK_LABEL}:cashOutPreferences`;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const numOrNull = (v: unknown): number | null => (isNum(v) ? v : null);

function normalizeSnapshot(raw: unknown): TermsSnapshot | undefined {
  const s = raw as Partial<TermsSnapshot> | undefined;
  if (!s || typeof s.anchorId !== "string" || typeof s.asset !== "string") return undefined;
  if (!isNum(s.feeFixed) || !isNum(s.feePercent) || !isNum(s.takenAt)) return undefined;
  return {
    anchorId: s.anchorId,
    asset: s.asset,
    feeFixed: s.feeFixed,
    feePercent: s.feePercent,
    minAmount: numOrNull(s.minAmount),
    maxAmount: numOrNull(s.maxAmount),
    takenAt: s.takenAt,
  };
}

/**
 * Migrates any stored record. Preferences saved before snapshots existed
 * load without one and are snapshotted silently on their next view.
 */
export function normalizePreference(raw: unknown): CashOutPreference | null {
  const p = raw as Partial<CashOutPreference> | undefined;
  if (
    !p ||
    typeof p.id !== "string" ||
    typeof p.anchorId !== "string" ||
    typeof p.asset !== "string" ||
    typeof p.transferServer !== "string"
  ) {
    return null;
  }
  return {
    id: p.id,
    anchorId: p.anchorId,
    asset: p.asset,
    transferServer: p.transferServer,
    typicalAmount:
      isNum(p.typicalAmount) && p.typicalAmount > 0 ? p.typicalAmount : DEFAULT_TYPICAL_AMOUNT,
    createdAt: isNum(p.createdAt) ? p.createdAt : 0,
    snapshot: normalizeSnapshot(p.snapshot),
  };
}

export function loadCashOutPreferences(): CashOutPreference[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.map(normalizePreference).filter((p): p is CashOutPreference => p !== null);
  } catch {
    return [];
  }
}

export function saveCashOutPreferences(prefs: CashOutPreference[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // Storage unavailable: the in-memory list keeps working for this session.
  }
}

/** Creates a preference with its terms snapshot recorded at save time. */
export function createPreference(
  input: Pick<CashOutPreference, "anchorId" | "asset" | "transferServer" | "typicalAmount">,
  terms: AnchorTerms,
  now: number
): CashOutPreference {
  return {
    ...input,
    id: `${input.anchorId}:${input.asset}:${now}`,
    createdAt: now,
    snapshot: takeSnapshot(input, terms, now),
  };
}
