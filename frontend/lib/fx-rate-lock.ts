/**
 * FX rate-lock windows for claim planning (issue #798).
 *
 * A recipient may plan a claim against a time-boxed quote window obtained
 * from a user-selected SEP-38 anchor (see `anchor-live.ts` for the SEP-1
 * discovery + SEP-10 authenticated `POST /quote` flow, and `sep38-fx.ts`
 * for display-only indicative quotes). This module is the pure state
 * machine for that window:
 *
 *   idle -> quoted -> expiring -> expired -> re-quoted (pending
 *   confirmation) -> quoted/expiring ...
 *
 * Invariants:
 * - The claim amount in the stream asset is fixed by accrual and is never
 *   mutated by quote state; only the conversion *estimate* moves, and only
 *   on an explicit re-quote the user confirms after seeing the rate diff.
 * - Expiry is anchor-provided (`expires_at`), never locally invented.
 * - Countdowns run on a server/ledger-anchored clock (see
 *   `clock-skew.ts` for the skew vocabulary): a server-time sample plus a
 *   monotonic elapsed reading, never the naive local wall clock. Near the
 *   boundary the window is treated as expired one epsilon early, and by
 *   the full bounded skew (MAX_SKEW_SECONDS) when no trusted server sample
 *   exists — erring toward re-quote, never toward converting on a stale
 *   rate.
 * - streampay never guarantees a rate. A firm lock, if any, is the
 *   anchor's; indicative windows guarantee nothing. The UI must say so.
 * - Abandoning mid-window resets to a fresh idle plan; no quote, diff, or
 *   confirmation leaks into the next claim.
 *
 * Amounts/rates are decimal strings; diff math is bigint fixed-point.
 */

import { EPSILON_SECONDS, MAX_SKEW_SECONDS } from "./clock-skew.ts";

/** Warn (phase `expiring`) once this much of the window remains. */
export const RATE_LOCK_WARN_WITHIN_MS = 30_000;

export type RateLockPhase =
  | "idle"
  | "quoted"
  | "expiring"
  | "expired"
  | "requoted";

export interface RateLockQuote {
  /** Anchor quote id for firm SEP-38 quotes; absent for indicative. */
  readonly id?: string;
  /** Human-readable anchor label; the lock, if any, is this anchor's. */
  readonly anchorName: string;
  /** True only for an anchor firm quote; indicative windows lock nothing. */
  readonly firm: boolean;
  readonly sellAsset: string;
  readonly buyAsset: string;
  /** Decimal-string price (sell per buy, per SEP-38). */
  readonly price: string;
  /** Decimal-string amounts as quoted by the anchor. */
  readonly sellAmount: string;
  readonly buyAmount: string;
  /** Anchor-provided expiry, epoch ms on the anchor/server clock. */
  readonly expiresAtMs: number;
  /** When the quote was received, epoch ms (server clock if known). */
  readonly quotedAtMs: number;
}

/**
 * A server/ledger time sample anchored to a monotonic reading, so later
 * "now" estimates are immune to local wall-clock jumps and skew.
 * `trusted` is false when no server sample exists (local clock assumed);
 * untrusted anchors get the full MAX_SKEW safety margin at expiry.
 */
export interface ServerClockAnchor {
  readonly serverTimeMs: number;
  readonly monotonicMs: number;
  readonly trusted: boolean;
}

export function anchorServerClock(params: {
  serverTimeMs: number;
  monotonicMs: number;
  trusted?: boolean;
}): ServerClockAnchor {
  return {
    serverTimeMs: params.serverTimeMs,
    monotonicMs: params.monotonicMs,
    trusted: params.trusted ?? true,
  };
}

/** Monotonic clock reading for anchoring/ticking (never wall time). */
export function monotonicNowMs(): number {
  return performance.now();
}

/** Estimated server/ledger now from an anchor + monotonic reading. */
export function serverNowMs(
  anchor: ServerClockAnchor,
  monotonicMs: number
): number {
  return anchor.serverTimeMs + Math.max(0, monotonicMs - anchor.monotonicMs);
}

/** Safety margin subtracted from expiry before conversion is allowed. */
export function expirySafetyMarginMs(anchor: ServerClockAnchor): number {
  return Number(anchor.trusted ? EPSILON_SECONDS : MAX_SKEW_SECONDS) * 1000;
}

export interface RateDiff {
  readonly oldPrice: string;
  readonly newPrice: string;
  /** Signed price change in bps (bigint fixed-point, floored toward zero). */
  readonly priceDeltaBps: bigint;
  readonly oldBuyAmount: string;
  readonly newBuyAmount: string;
  /** Signed buy-amount change as a decimal string. */
  readonly buyAmountDelta: string;
  /** Anchor gave a shorter window on re-quote than the previous quote. */
  readonly expiryShortened: boolean;
  readonly oldExpiresAtMs: number;
  readonly newExpiresAtMs: number;
}

export interface RateLockState {
  readonly phase: RateLockPhase;
  /** Stream asset the claim is denominated in; fixed by accrual. */
  readonly streamAsset: string;
  /** Claim amount in smallest stream-asset units; quote state never moves it. */
  readonly claimAmountSmallestUnits: bigint;
  /** The quote the current conversion estimate is based on. */
  readonly activeQuote: RateLockQuote | null;
  /** A re-quote awaiting explicit diff confirmation; not yet the estimate. */
  readonly pendingQuote: RateLockQuote | null;
  readonly pendingDiff: RateDiff | null;
  readonly warnWithinMs: number;
}

export function createRateLockPlan(params: {
  streamAsset: string;
  claimAmountSmallestUnits: bigint;
  warnWithinMs?: number;
}): RateLockState {
  if (params.claimAmountSmallestUnits < 0n) {
    throw new RangeError("claimAmountSmallestUnits cannot be negative.");
  }
  return {
    phase: "idle",
    streamAsset: params.streamAsset,
    claimAmountSmallestUnits: params.claimAmountSmallestUnits,
    activeQuote: null,
    pendingQuote: null,
    pendingDiff: null,
    warnWithinMs: params.warnWithinMs ?? RATE_LOCK_WARN_WITHIN_MS,
  };
}

const DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const SCALE = 12;

function parseDecimalScaled(value: string): bigint {
  const trimmed = value.trim();
  if (!DECIMAL_RE.test(trimmed)) {
    throw new Error(`Invalid decimal value: '${value}'`);
  }
  const [whole, frac = ""] = trimmed.split(".");
  return BigInt(`${whole || "0"}${frac.padEnd(SCALE, "0").slice(0, SCALE)}`);
}

function formatDecimalScaled(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const str = abs.toString().padStart(SCALE + 1, "0");
  const whole = str.slice(0, str.length - SCALE);
  const frac = str.slice(str.length - SCALE).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

export function diffQuotes(
  oldQuote: RateLockQuote,
  newQuote: RateLockQuote
): RateDiff {
  const oldPrice = parseDecimalScaled(oldQuote.price);
  const newPrice = parseDecimalScaled(newQuote.price);
  if (oldPrice <= 0n) throw new Error("Previous quote price must be positive.");
  const priceDeltaBps = ((newPrice - oldPrice) * 10_000n) / oldPrice;
  const buyDelta =
    parseDecimalScaled(newQuote.buyAmount) -
    parseDecimalScaled(oldQuote.buyAmount);
  const oldWindow = oldQuote.expiresAtMs - oldQuote.quotedAtMs;
  const newWindow = newQuote.expiresAtMs - newQuote.quotedAtMs;
  return {
    oldPrice: oldQuote.price,
    newPrice: newQuote.price,
    priceDeltaBps,
    oldBuyAmount: oldQuote.buyAmount,
    newBuyAmount: newQuote.buyAmount,
    buyAmountDelta: formatDecimalScaled(buyDelta),
    expiryShortened: newWindow < oldWindow,
    oldExpiresAtMs: oldQuote.expiresAtMs,
    newExpiresAtMs: newQuote.expiresAtMs,
  };
}

function phaseAt(
  state: RateLockState,
  quote: RateLockQuote,
  nowMs: number,
  marginMs: number
): RateLockPhase {
  const remaining = quote.expiresAtMs - marginMs - nowMs;
  if (remaining <= 0) return "expired";
  if (remaining <= state.warnWithinMs) return "expiring";
  return "quoted";
}

function assertQuoteUsable(quote: RateLockQuote, nowMs: number): void {
  parseDecimalScaled(quote.price);
  parseDecimalScaled(quote.buyAmount);
  if (!Number.isFinite(quote.expiresAtMs) || quote.expiresAtMs <= nowMs) {
    throw new Error(
      "Anchor quote is already expired; refusing to open a rate-lock window on it. Fetch a fresh quote."
    );
  }
}

/**
 * Open a window from the first quote. Only valid from `idle`; use
 * `applyRequote` once a window exists so the estimate never changes
 * silently.
 */
export function applyQuote(
  state: RateLockState,
  quote: RateLockQuote,
  clock: ServerClockAnchor,
  monotonicMs: number
): RateLockState {
  if (state.phase !== "idle" || state.activeQuote) {
    throw new Error("A rate-lock window already exists; use applyRequote.");
  }
  const nowMs = serverNowMs(clock, monotonicMs);
  assertQuoteUsable(quote, nowMs);
  return {
    ...state,
    phase: phaseAt(state, quote, nowMs, expirySafetyMarginMs(clock)),
    activeQuote: quote,
    pendingQuote: null,
    pendingDiff: null,
  };
}

/**
 * Explicit re-quote: stages the new quote as pending with an explicit
 * old-vs-new diff. The conversion estimate stays on the old quote until
 * `confirmRequote`. Valid from any phase with an active quote, including
 * `expired` (the only way out of expiry) and `requoted` (re-staging
 * replaces the pending quote, diff still against the active estimate).
 */
export function applyRequote(
  state: RateLockState,
  quote: RateLockQuote,
  clock: ServerClockAnchor,
  monotonicMs: number
): RateLockState {
  if (!state.activeQuote) {
    throw new Error("No active quote to re-quote against; use applyQuote.");
  }
  const nowMs = serverNowMs(clock, monotonicMs);
  assertQuoteUsable(quote, nowMs);
  return {
    ...state,
    phase: "requoted",
    pendingQuote: quote,
    pendingDiff: diffQuotes(state.activeQuote, quote),
  };
}

/**
 * Confirm the staged re-quote: it becomes the active estimate and the
 * window phase is recomputed (an anchor-shortened window may land
 * straight in `expiring`, or `expired` if it lapsed while confirming).
 */
export function confirmRequote(
  state: RateLockState,
  clock: ServerClockAnchor,
  monotonicMs: number
): RateLockState {
  if (state.phase !== "requoted" || !state.pendingQuote) {
    throw new Error("No pending re-quote to confirm.");
  }
  const nowMs = serverNowMs(clock, monotonicMs);
  const quote = state.pendingQuote;
  return {
    ...state,
    phase: phaseAt(state, quote, nowMs, expirySafetyMarginMs(clock)),
    activeQuote: quote,
    pendingQuote: null,
    pendingDiff: null,
  };
}

/** Reject the staged re-quote; the old estimate and its phase stand. */
export function rejectRequote(
  state: RateLockState,
  clock: ServerClockAnchor,
  monotonicMs: number
): RateLockState {
  if (!state.activeQuote) return { ...state, phase: "idle" };
  const nowMs = serverNowMs(clock, monotonicMs);
  return {
    ...state,
    phase: phaseAt(state, state.activeQuote, nowMs, expirySafetyMarginMs(clock)),
    pendingQuote: null,
    pendingDiff: null,
  };
}

/**
 * Advance time: quoted -> expiring -> expired. A pending re-quote keeps
 * its phase (confirmation recomputes), but `canProceedToConversion`
 * still refuses while it is unconfirmed or the active window lapsed.
 */
export function tickRateLock(
  state: RateLockState,
  clock: ServerClockAnchor,
  monotonicMs: number
): RateLockState {
  if (!state.activeQuote || state.phase === "requoted") return state;
  const nowMs = serverNowMs(clock, monotonicMs);
  const phase = phaseAt(
    state,
    state.activeQuote,
    nowMs,
    expirySafetyMarginMs(clock)
  );
  return phase === state.phase ? state : { ...state, phase };
}

export interface RateLockEvaluation {
  readonly phase: RateLockPhase;
  /** Ms until the safety-margined expiry; 0 when expired/idle. */
  readonly remainingMs: number;
  readonly canProceed: boolean;
  readonly reason:
    | "ok"
    | "no_quote"
    | "expired"
    | "requote_unconfirmed";
}

/** Pure evaluation at a monotonic instant; the conversion gate. */
export function evaluateRateLock(
  state: RateLockState,
  clock: ServerClockAnchor,
  monotonicMs: number
): RateLockEvaluation {
  if (!state.activeQuote) {
    return { phase: "idle", remainingMs: 0, canProceed: false, reason: "no_quote" };
  }
  const nowMs = serverNowMs(clock, monotonicMs);
  const marginMs = expirySafetyMarginMs(clock);
  const remainingMs = Math.max(
    0,
    state.activeQuote.expiresAtMs - marginMs - nowMs
  );
  if (state.phase === "requoted" || state.pendingQuote) {
    // Even if the old window is still open, a staged re-quote must be
    // confirmed or rejected first — the estimate on screen is in flux.
    return {
      phase: "requoted",
      remainingMs,
      canProceed: false,
      reason: "requote_unconfirmed",
    };
  }
  const phase = phaseAt(state, state.activeQuote, nowMs, marginMs);
  if (phase === "expired") {
    return { phase, remainingMs: 0, canProceed: false, reason: "expired" };
  }
  return { phase, remainingMs, canProceed: true, reason: "ok" };
}

export function canProceedToConversion(
  state: RateLockState,
  clock: ServerClockAnchor,
  monotonicMs: number
): boolean {
  return evaluateRateLock(state, clock, monotonicMs).canProceed;
}

/**
 * Abandon mid-window: back to a fresh idle plan for the same claim.
 * No quote, diff, or confirmation survives into the next claim.
 */
export function abandonRateLock(state: RateLockState): RateLockState {
  return createRateLockPlan({
    streamAsset: state.streamAsset,
    claimAmountSmallestUnits: state.claimAmountSmallestUnits,
    warnWithinMs: state.warnWithinMs,
  });
}

/**
 * The conversion estimate the user is planning against: always the
 * active (confirmed) quote, never a pending re-quote, and null once
 * expired so a stale rate is never presented as current.
 */
export function conversionEstimate(
  state: RateLockState,
  clock: ServerClockAnchor,
  monotonicMs: number
): { buyAmount: string; buyAsset: string; price: string; firm: boolean } | null {
  const evaluation = evaluateRateLock(state, clock, monotonicMs);
  if (!state.activeQuote || evaluation.phase === "expired") return null;
  const q = state.activeQuote;
  return {
    buyAmount: q.buyAmount,
    buyAsset: q.buyAsset,
    price: q.price,
    firm: q.firm,
  };
}
