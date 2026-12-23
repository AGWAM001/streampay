/**
 * Explainable stream health scoring (issue #825).
 *
 * Health is operational ("will this payroll stream run dry or sit unclaimed?"),
 * not abuse detection (#582). Every score is a deterministic function of the
 * folded stream facts at a chain-time instant: no ML model, no wall clock, no
 * random input. The same journal and the same `as_of` ledger always produce the
 * same score and factors, which is what makes backfilled scores verifiable.
 */
import { createHash } from "node:crypto";
import {
  factRemainingEscrow,
  factUnclaimed,
  factUpcomingLiability,
  type StreamFactState,
} from "../facts/stream-facts.js";

export const HEALTH_SCHEMA_VERSION = "streampay.health-score/v1";
export const HEALTH_ALERT_EVENT_NAME = "health_alert";

export type HealthBand = "healthy" | "watch" | "at_risk";
export const HEALTH_BANDS: readonly HealthBand[] = ["healthy", "watch", "at_risk"];

export type HealthFactorName =
  | "funding_coverage"
  | "runway"
  | "claim_cadence"
  | "pause_history"
  | "rate_stability"
  | "depletion_alignment";

export interface HealthScoringConfig {
  /** Unclaimed share of deposit (basis points) at or below which cadence scores 100. */
  unclaimedLowBps: number;
  /** Unclaimed share of deposit (basis points) at or above which cadence scores 0. */
  unclaimedHighBps: number;
  /** Score threshold for the healthy band (inclusive). */
  healthyMinScore: number;
  /** Score threshold for the watch band (inclusive); below is at_risk. */
  watchMinScore: number;
}

export const DEFAULT_HEALTH_SCORING: HealthScoringConfig = {
  unclaimedLowBps: 500,
  unclaimedHighBps: 5_000,
  healthyMinScore: 75,
  watchMinScore: 50,
};

export const HEALTH_FACTOR_WEIGHTS: Record<HealthFactorName, number> = {
  funding_coverage: 30,
  runway: 20,
  claim_cadence: 20,
  pause_history: 10,
  rate_stability: 10,
  depletion_alignment: 10,
};

export interface HealthFactor {
  name: HealthFactorName;
  weight: number;
  /** 0..100 for this factor. */
  score: number;
  /** score × weight (0..weight×100). */
  weighted_points: number;
  explanation: string;
  metrics: Record<string, string | number | boolean>;
}

export interface StreamHealthScore {
  schema_version: string;
  stream_id: string;
  sender: string;
  recipient: string;
  token: string;
  score: number;
  band: HealthBand;
  as_of_ms: number;
  as_of_ledger: number;
  input_hash: string;
  factors: HealthFactor[];
  status: StreamFactState["status"];
  deposit: string;
  unclaimed: string;
  remaining_escrow: string;
  runway_seconds: number;
  ends_at_ms: number;
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function bps(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) return 0;
  return Number((numerator * 10_000n) / denominator);
}

function factor(
  name: HealthFactorName,
  score: number,
  explanation: string,
  metrics: Record<string, string | number | boolean>,
): HealthFactor {
  const clean = clampScore(score);
  const weight = HEALTH_FACTOR_WEIGHTS[name];
  return {
    name,
    weight,
    score: clean,
    weighted_points: clean * weight,
    explanation,
    metrics,
  };
}

export function healthBand(score: number, config: HealthScoringConfig = DEFAULT_HEALTH_SCORING): HealthBand {
  if (score >= config.healthyMinScore) return "healthy";
  if (score >= config.watchMinScore) return "watch";
  return "at_risk";
}

export interface ScoreStreamInput {
  state: StreamFactState;
  asOfMs: number;
  asOfLedger?: number;
  /** Count of `rate_change_accepted` events up to asOf. */
  rateChanges?: number;
  /** Count of `stream_topped_up` events up to asOf. */
  topUps?: number;
  config?: HealthScoringConfig;
}

function inputHash(input: ScoreStreamInput, asOfMs: number): string {
  const { state } = input;
  const canonical = {
    as_of_ms: asOfMs,
    stream: {
      stream_id: state.stream_id,
      sender: state.sender,
      recipient: state.recipient,
      token: state.token,
      deposit: state.deposit.toString(),
      claimed: state.claimed.toString(),
      settled: state.settled.toString(),
      refunded: state.refunded.toString(),
      start_ms: state.start_ms,
      end_ms: state.end_ms,
      rate_per_second: state.rate_per_second.toString(),
      status: state.status,
      paused_at_ms: state.paused_at_ms,
      visible_from_ms: state.visible_from_ms,
      segments: state.segments.map((segment) => ({
        start_ms: segment.start_ms,
        end_ms: segment.end_ms,
        allocation: segment.allocation.toString(),
        basis_seconds: segment.basis_seconds.toString(),
      })),
      pauses: state.pauses,
      refund_target: state.refund_target,
      created_ms: state.created_ms,
      terminal_ms: state.terminal_ms,
      last_event_ms: state.last_event_ms,
      updated_seq: state.updated_seq,
    },
    rate_changes: input.rateChanges ?? 0,
    top_ups: input.topUps ?? 0,
    config: input.config ?? DEFAULT_HEALTH_SCORING,
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(canonical)).digest("hex")}`;
}

export function scoreStream(input: ScoreStreamInput): StreamHealthScore {
  const config = input.config ?? DEFAULT_HEALTH_SCORING;
  const state = input.state;
  const asOfMs = input.asOfMs;
  const asOfLedger = input.asOfLedger ?? 0;
  const terminal = state.status === "cancelled" || state.status === "depleted";
  const paused = state.status === "paused";
  const escrow = factRemainingEscrow(state);
  const upcoming = factUpcomingLiability(state, asOfMs);
  const unclaimed = factUnclaimed(state, asOfMs);
  const frozenAt = paused && state.paused_at_ms !== null ? Math.min(asOfMs, state.paused_at_ms) : asOfMs;
  const runwaySeconds = terminal ? 0 : Math.max(0, Math.floor((state.end_ms - frozenAt) / 1000));

  // 1. Funding coverage: does remaining escrow cover the scheduled tail?
  let fundingScore = 100;
  let fundingExplanation: string;
  if (terminal || upcoming === 0n) {
    fundingExplanation =
      upcoming === 0n
        ? "No future accrual is scheduled, so no further funding is required."
        : "Stream is terminal; its scheduled funding obligation is complete.";
  } else if (escrow >= upcoming) {
    fundingExplanation = "Remaining escrow covers the scheduled accrual through the stream's end.";
  } else {
    const coverageBps = bps(escrow, upcoming);
    fundingScore = clampScore(coverageBps / 100);
    fundingExplanation = `Remaining escrow covers ${(coverageBps / 100).toFixed(2)}% of the scheduled accrual through the stream's end.`;
  }
  const funding = factor("funding_coverage", fundingScore, fundingExplanation, {
    remaining_escrow: escrow.toString(),
    scheduled_remaining: upcoming.toString(),
    fully_funded: escrow >= upcoming,
  });

  // 2. Runway: time remaining before scheduled end, frozen while paused.
  //    A stream that is fully funded and ending soon is healthy: ending is not
  //    itself a defect. The factor drops only when the tail is underfunded.
  let runwayScore = 100;
  let runwayExplanation: string;
  if (terminal) {
    runwayExplanation = "Stream is terminal; runway is complete.";
  } else if (paused) {
    runwayScore = fundingScore;
    runwayExplanation =
      fundingScore === 100
        ? "Stream is paused; runway is frozen rather than decaying with wall time."
        : "Stream is paused with a shortfall against its remaining scheduled accrual.";
  } else if (escrow >= upcoming) {
    runwayExplanation = `Stream is funded through its scheduled end in ${Math.floor(runwaySeconds / 86400)} day(s); a near end is not a shortfall.`;
  } else {
    runwayScore = fundingScore;
    runwayExplanation = "Runway is shorter than the scheduled remaining accrual because escrow is short.";
  }
  const runway = factor("runway", runwayScore, runwayExplanation, {
    runway_seconds: runwaySeconds,
    runway_days: Math.floor(runwaySeconds / 86400),
    frozen: paused,
    ends_at_ms: state.end_ms,
  });

  // 3. Claim cadence: unclaimed accrued balance relative to deposit.
  const unclaimedBps = bps(unclaimed, state.deposit);
  let cadenceScore = 100;
  if (unclaimedBps > config.unclaimedLowBps) {
    if (unclaimedBps >= config.unclaimedHighBps) {
      cadenceScore = 0;
    } else {
      cadenceScore = clampScore(
        (100 * (config.unclaimedHighBps - unclaimedBps)) /
          Math.max(1, config.unclaimedHighBps - config.unclaimedLowBps),
      );
    }
  }
  const cadenceExplanation =
    unclaimedBps <= config.unclaimedLowBps
      ? "Unclaimed accrued balance is within the low threshold."
      : `Unclaimed accrued balance is ${(unclaimedBps / 100).toFixed(2)}% of deposit; claims have not kept pace with accrual.`;
  const cadence = factor("claim_cadence", cadenceScore, cadenceExplanation, {
    unclaimed: unclaimed.toString(),
    unclaimed_ratio_bps: unclaimedBps,
    low_threshold_bps: config.unclaimedLowBps,
    high_threshold_bps: config.unclaimedHighBps,
  });

  // 4. Pause history: cumulative paused time over the stream's life.
  let pausedMs = 0;
  for (const pause of state.pauses) {
    const end = pause.resumed_at_ms ?? asOfMs;
    const clippedEnd = Math.min(asOfMs, end);
    if (clippedEnd > pause.paused_at_ms) pausedMs += clippedEnd - pause.paused_at_ms;
  }
  const elapsedMs = Math.max(1, asOfMs - state.created_ms);
  const pausedRatioBps = Math.min(10_000, Math.floor((pausedMs * 10_000) / elapsedMs));
  let pauseScore = 100;
  if (paused) pauseScore = Math.max(40, 100 - Math.floor((pausedRatioBps * 60) / 10_000));
  else if (pausedMs > 0) pauseScore = Math.max(40, 100 - Math.floor((pausedRatioBps * 60) / 10_000));
  if (paused) pauseScore = Math.min(pauseScore, 70);
  const pauseExplanation =
    pausedMs === 0 && !paused
      ? "Stream has never been paused."
      : paused
        ? `Stream is currently paused (${Math.floor(pausedMs / 1000)} paused second(s) so far).`
        : `Stream was paused for ${Math.floor(pausedMs / 1000)} second(s) (${(pausedRatioBps / 100).toFixed(2)}% of its life).`;
  const pause = factor("pause_history", pauseScore, pauseExplanation, {
    paused_ms: pausedMs,
    paused_ratio_bps: pausedRatioBps,
    currently_paused: paused,
  });

  // 5. Rate stability: renegotiations and top-ups are normal, but frequent rate
  //    changes make the remaining schedule less predictable.
  const rateChanges = Math.max(0, Math.floor(input.rateChanges ?? 0));
  const topUps = Math.max(0, Math.floor(input.topUps ?? 0));
  const rateScore = rateChanges === 0 ? 100 : rateChanges === 1 ? 90 : Math.max(40, 100 - 10 * rateChanges);
  const rateExplanation =
    rateChanges === 0
      ? "No rate changes; the schedule has been stable."
      : `${rateChanges} rate change(s) recorded; the current top-up state is reflected in the remaining schedule.`;
  const rateStability = factor("rate_stability", rateScore, rateExplanation, {
    rate_changes: rateChanges,
    top_ups: topUps,
  });

  // 6. Depletion alignment: at the current rate, does escrow last through the
  //    scheduled end? Paused streams compare against the frozen schedule.
  let depletionScore = 100;
  let depletionExplanation: string;
  if (terminal) {
    depletionExplanation = "Stream is terminal; depletion timing is closed.";
  } else if (state.rate_per_second <= 0n) {
    depletionExplanation = "Stream has a zero rate; depletion timing is not applicable.";
  } else {
    const endFrom = terminal ? asOfMs : paused ? frozenAt : asOfMs;
    const remainingSeconds = BigInt(Math.max(0, Math.floor((state.end_ms - endFrom) / 1000)));
    const availableSeconds = escrow / state.rate_per_second;
    if (availableSeconds >= remainingSeconds) {
      depletionExplanation = "At the current rate, escrow lasts through the scheduled end.";
    } else {
      const ratioBps = remainingSeconds > 0n ? bps(availableSeconds, remainingSeconds) : 0;
      depletionScore = clampScore(ratioBps / 100);
      depletionExplanation = `At the current rate, escrow depletes after ${availableSeconds} second(s) versus ${remainingSeconds} second(s) remaining in the schedule.`;
    }
  }
  const depletion = factor("depletion_alignment", depletionScore, depletionExplanation, {
    rate_per_second: state.rate_per_second.toString(),
    scheduled_remaining_seconds: Math.max(0, Math.floor((state.end_ms - frozenAt) / 1000)),
  });

  const factors = [funding, runway, cadence, pause, rateStability, depletion];
  const points = factors.reduce((sum, item) => sum + item.weighted_points, 0);
  const score = Math.round(points / 100);
  return {
    schema_version: HEALTH_SCHEMA_VERSION,
    stream_id: state.stream_id,
    sender: state.sender,
    recipient: state.recipient,
    token: state.token,
    score,
    band: healthBand(score, config),
    as_of_ms: asOfMs,
    as_of_ledger: asOfLedger,
    input_hash: inputHash(input, asOfMs),
    factors,
    status: state.status,
    deposit: state.deposit.toString(),
    unclaimed: unclaimed.toString(),
    remaining_escrow: escrow.toString(),
    runway_seconds: runwaySeconds,
    ends_at_ms: state.end_ms,
  };
}

