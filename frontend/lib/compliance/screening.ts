/**
 * Screening result types and the development mock source.
 *
 * StreamPay does not run a sanctions/screening provider itself. This module
 * defines the typed contract (`ScreeningResult`) that a future provider
 * integration will populate, plus an in-memory mock source used by the review
 * queue UI and its tests in development. No provider API keys, no external
 * calls, and no live provider hooks are faked here.
 *
 * Custody / legal boundary: the queue records operator review only. A
 * disposition does not block or unblock streams, freeze funds, or make a legal
 * determination. StreamPay does not custody funds or collect KYC.
 */

export type ScreeningStatus = "clear" | "flagged" | "inconclusive";

/** One provider screening result for a single Stellar subject address. */
export interface ScreeningResult {
  /** The Stellar account address that was screened. */
  subject: string;
  /** Screening outcome. */
  status: ScreeningStatus;
  /** Provider-returned reason codes. May be empty; unknown codes pass through verbatim. */
  reasonCodes: string[];
  /** When the screening was performed, epoch milliseconds. */
  screenedAt: number;
  /** Provider-supplied reference id for this screening. */
  providerReferenceId: string;
}

/** Operator disposition recorded against a screening result. */
export interface ScreeningDisposition {
  kind: "acknowledged" | "escalated" | "dismissed";
  /** Optional free-text note. Operators must not enter sensitive personal data. */
  note?: string;
  /** Epoch milliseconds when the disposition was recorded. */
  recordedAt: number;
  /** Wallet address of the operator who recorded it. */
  recordedBy: string;
}

/** A screening result merged with any recorded disposition and staleness flag. */
export interface ScreeningReviewItem extends ScreeningResult {
  disposition?: ScreeningDisposition;
  /** True when the screening predates the staleness threshold. */
  stale: boolean;
}

/** Screenings older than this are labelled "stale" in the queue (30 days). */
export const SCREENING_STALENESS_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;

/** Storage key scope mirroring frontend/lib/storage.ts: per network + address. */
export const SCREENING_DISPOSITION_STORAGE_KEY_PREFIX =
  "streampay:screening:dispositions";

/**
 * Development mock source. Replace with a real provider adapter when
 * sanctions screening is in scope. Returns a fixed fixture set so the queue
 * and its tests are deterministic.
 */
export const MOCK_SCREENING_RESULTS: ScreeningResult[] = [
  {
    subject: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    status: "flagged",
    reasonCodes: ["SANCTIONS_LIST", "HIGH_RISK_JURISDICTION"],
    screenedAt: Date.now() - 10 * 60 * 1000, // 10 minutes ago
    providerReferenceId: "screen_001",
  },
  {
    subject: "GCA2ZMHVZ3AU6B2OHKGZB3HH5LXP3MD5XQ3W2P7WZQQ7LXK4E47QS3",
    status: "inconclusive",
    reasonCodes: [],
    screenedAt: Date.now() - 60 * 60 * 1000, // 1 hour ago
    providerReferenceId: "screen_002",
  },
  {
    subject: "GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG",
    status: "clear",
    reasonCodes: [],
    screenedAt: Date.now() - 2 * 60 * 60 * 1000, // 2 hours ago
    providerReferenceId: "screen_003",
  },
  {
    subject: "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U",
    status: "flagged",
    reasonCodes: ["PEP"],
    screenedAt: Date.now() - 3 * 24 * 60 * 60 * 1000, // 3 days ago
    providerReferenceId: "screen_004",
  },
  {
    subject: "GBRXLL6E4SCKQ4E4G3Y2R4S73U6Z5G2Y5H6N4Q7R8S9T0U1V2W3X4Y5",
    status: "clear",
    reasonCodes: [],
    screenedAt: Date.now() - 45 * 24 * 60 * 60 * 1000, // 45 days ago -> stale
    providerReferenceId: "screen_005",
  },
  {
    subject: "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR",
    status: "flagged",
    reasonCodes: ["UNKNOWN_CODE_X"],
    screenedAt: Date.now() - 5 * 24 * 60 * 60 * 1000, // 5 days ago
    providerReferenceId: "screen_006",
  },
];

/**
 * Whether the built-in development/test mock screening source is enabled.
 *
 * Production builds keep mock data OFF by default so real users never see
 * fabricated sanctions flags. It can be explicitly toggled with
 * `NEXT_PUBLIC_ENABLE_MOCK_SCREENING="true" | "false"`.
 */
export function isMockScreeningEnabled(): boolean {
  if (process.env.NEXT_PUBLIC_ENABLE_MOCK_SCREENING === "true") return true;
  if (process.env.NEXT_PUBLIC_ENABLE_MOCK_SCREENING === "false") return false;
  return process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
}

/**
 * List screening results, optionally filtered to one subject address.
 * Returns an empty array when the mock source is disabled (e.g. production
 * builds without a real provider integration).
 *
 * Older duplicates per subject remain included so history stays visible in
 * the detail view.
 */
export function listScreeningResults(subject?: string): ScreeningResult[] {
  if (!isMockScreeningEnabled()) {
    return [];
  }
  let results = [...MOCK_SCREENING_RESULTS];
  if (subject) {
    results = results.filter((r) => r.subject === subject);
  }
  return results;
}

/** Compute staleness against the documented threshold. */
export function isStale(screenedAt: number, now: number = Date.now()): boolean {
  return now - screenedAt > SCREENING_STALENESS_THRESHOLD_MS;
}
