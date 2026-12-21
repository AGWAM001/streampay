/**
 * Deterministic operator period-summary report generator (issue #872).
 *
 * Uses only existing materialized analytics aggregates (M22):
 *   - `analytics_accrual_buckets` (per-asset realized flows and event counts in the period)
 *   - `analytics_asset_totals` (cumulative per-asset totals and live escrow snapshot)
 *
 * Deliberately never reads `analytics_address_totals` or any address-level
 * table. Applies `redaction.ts` as defense-in-depth so no wallet/account
 * address can ever leak into a generated report.
 */

import type { AnalyticsStore } from "../analytics/store.js";
import { ADDRESS_KEYS, isStellarAddress, redactAddress } from "../redaction.js";
import { canonicalizeJson } from "../webhooks/hmac.js";
import {
  DEFAULT_REPORT_MAX_BUCKETS,
  REPORT_SCHEMA,
  type AssetPeriodSummary,
  type AssetSnapshotSummary,
  type PeriodSummaryReport,
} from "./types.js";

/**
 * Thrown when a reporting period contains more accrual buckets than the
 * configured `maxBuckets` read cap. Prevents silently publishing a truncated
 * period summary.
 */
export class ReportTruncationError extends Error {
  constructor(
    readonly maxBuckets: number,
    readonly periodStartMs: number,
    readonly periodEndMs: number
  ) {
    super(
      `period [${new Date(periodStartMs).toISOString()}, ${new Date(periodEndMs).toISOString()}) ` +
        `exceeded maxBuckets limit (${maxBuckets}); refusing to produce a truncated report`
    );
    this.name = "ReportTruncationError";
  }
}

/**
 * Defense-in-depth redaction pass using `indexer/src/redaction.ts`.
 *
 * Preserves Soroban token contract IDs under the aggregate `asset` key (public
 * asset identifiers, not user wallets) while redacting any Stellar account
 * address (`G...`) anywhere in the object and any address-keyed field from
 * `ADDRESS_KEYS` (e.g. `sender`, `recipient`).
 */
export function sanitizeReportPayload<T>(value: T): T {
  const walk = (node: unknown, key?: string): unknown => {
    if (typeof node === "string") {
      if (key === "asset") {
        // Asset identifiers are Soroban token contract IDs (`C...` or `native`).
        // If a wallet (`G...`) were ever mistakenly placed here, still redact it.
        return node.startsWith("G") && isStellarAddress(node) ? redactAddress(node, true) : node;
      }
      if (key !== undefined && ADDRESS_KEYS.has(key) && node.length > 8) {
        return redactAddress(node, true);
      }
      return isStellarAddress(node) ? redactAddress(node, true) : node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = walk(v, k);
      }
      return out;
    }
    return node;
  };
  return walk(value) as T;
}

export interface GenerateReportInput {
  reportId: string;
  scheduleId: string;
  periodStartMs: number;
  periodEndMs: number;
  generatedAtMs: number;
  maxBuckets?: number;
}

export interface GeneratedReport {
  report: PeriodSummaryReport;
  json: string;
}

/**
 * Generates a deterministic JSON period-summary report from existing analytics
 * views. For identical inputs and analytics state, `json` is byte-for-byte
 * identical.
 */
export function generatePeriodSummaryReport(
  analytics: AnalyticsStore,
  input: GenerateReportInput
): GeneratedReport {
  const { reportId, scheduleId, periodStartMs, periodEndMs, generatedAtMs } = input;
  if (!Number.isSafeInteger(periodStartMs) || !Number.isSafeInteger(periodEndMs) || periodEndMs <= periodStartMs) {
    throw new Error("periodEndMs must be strictly greater than periodStartMs");
  }

  const maxBuckets = input.maxBuckets ?? DEFAULT_REPORT_MAX_BUCKETS;
  // Request one extra row beyond maxBuckets so we can detect truncation without
  // silently dropping buckets.
  const buckets = analytics.readBuckets({
    fromMs: periodStartMs,
    toMs: periodEndMs - 1,
    limit: maxBuckets + 1,
  });
  if (buckets.length > maxBuckets) {
    throw new ReportTruncationError(maxBuckets, periodStartMs, periodEndMs);
  }

  const assets = analytics.readAsset();
  const assetWatermark = analytics.watermark("asset_totals");
  const bucketWatermark = analytics.watermark("accrual_buckets");

  // Fold period buckets by asset using BigInt arithmetic.
  const periodMap = new Map<
    string,
    {
      bucketCount: number;
      funded: bigint;
      claimed: bigint;
      settled: bigint;
      refunded: bigint;
      streamsCreated: bigint;
      cancellations: bigint;
      withdrawals: bigint;
    }
  >();

  let totalPeriodBuckets = 0;
  let totalPeriodFunded = 0n;
  let totalPeriodClaimed = 0n;
  let totalPeriodSettled = 0n;
  let totalPeriodRefunded = 0n;
  let totalPeriodStreamsCreated = 0n;
  let totalPeriodCancellations = 0n;
  let totalPeriodWithdrawals = 0n;

  for (const row of buckets) {
    let agg = periodMap.get(row.token);
    if (!agg) {
      agg = {
        bucketCount: 0,
        funded: 0n,
        claimed: 0n,
        settled: 0n,
        refunded: 0n,
        streamsCreated: 0n,
        cancellations: 0n,
        withdrawals: 0n,
      };
      periodMap.set(row.token, agg);
    }
    agg.bucketCount += 1;
    agg.funded += row.funded;
    agg.claimed += row.claimed;
    agg.settled += row.settled;
    agg.refunded += row.refunded;
    agg.streamsCreated += row.streams_created;
    agg.cancellations += row.cancellations;
    agg.withdrawals += row.withdrawals;

    totalPeriodBuckets += 1;
    totalPeriodFunded += row.funded;
    totalPeriodClaimed += row.claimed;
    totalPeriodSettled += row.settled;
    totalPeriodRefunded += row.refunded;
    totalPeriodStreamsCreated += row.streams_created;
    totalPeriodCancellations += row.cancellations;
    totalPeriodWithdrawals += row.withdrawals;
  }

  const periodByAsset: AssetPeriodSummary[] = [...periodMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([asset, agg]) => ({
      asset,
      bucket_count: agg.bucketCount,
      funded: agg.funded.toString(),
      claimed: agg.claimed.toString(),
      settled: agg.settled.toString(),
      refunded: agg.refunded.toString(),
      streams_created: agg.streamsCreated.toString(),
      cancellations: agg.cancellations.toString(),
      withdrawals: agg.withdrawals.toString(),
    }));

  // Cumulative per-asset snapshot from `analytics_asset_totals` (M22).
  let totalCumCreated = 0n;
  let totalCumActive = 0n;
  let totalCumFunded = 0n;
  let totalCumClaimed = 0n;
  let totalCumSettled = 0n;
  let totalCumRefunded = 0n;
  let totalCumEscrow = 0n;
  let totalCumRate = 0n;

  const cumulativeByAsset: AssetSnapshotSummary[] = [...assets]
    .sort((a, b) => (a.token < b.token ? -1 : a.token > b.token ? 1 : 0))
    .map((row) => {
      totalCumCreated += row.streams_created;
      totalCumActive += row.streams_active;
      totalCumFunded += row.funded;
      totalCumClaimed += row.claimed;
      totalCumSettled += row.settled;
      totalCumRefunded += row.refunded;
      totalCumEscrow += row.escrow_remaining;
      totalCumRate += row.rate_per_second;
      return {
        asset: row.token,
        streams_created: row.streams_created.toString(),
        streams_active: row.streams_active.toString(),
        funded: row.funded.toString(),
        claimed: row.claimed.toString(),
        settled: row.settled.toString(),
        refunded: row.refunded.toString(),
        escrow_remaining: row.escrow_remaining.toString(),
        rate_per_second: row.rate_per_second.toString(),
      };
    });

  const rawReport: PeriodSummaryReport = {
    schema: REPORT_SCHEMA,
    report_id: reportId,
    schedule_id: scheduleId,
    period_start: new Date(periodStartMs).toISOString(),
    period_end: new Date(periodEndMs).toISOString(),
    generated_at: new Date(generatedAtMs).toISOString(),
    bucket_ms: analytics.config.bucketMs,
    watermark: {
      asset_totals_seq: assetWatermark.last_seq,
      asset_totals_ledger: assetWatermark.last_ledger,
      accrual_buckets_seq: bucketWatermark.last_seq,
      accrual_buckets_ledger: bucketWatermark.last_ledger,
    },
    period_totals: {
      asset_count: periodByAsset.length,
      bucket_count: totalPeriodBuckets,
      funded: totalPeriodFunded.toString(),
      claimed: totalPeriodClaimed.toString(),
      settled: totalPeriodSettled.toString(),
      refunded: totalPeriodRefunded.toString(),
      streams_created: totalPeriodStreamsCreated.toString(),
      cancellations: totalPeriodCancellations.toString(),
      withdrawals: totalPeriodWithdrawals.toString(),
    },
    period_by_asset: periodByAsset,
    cumulative_totals: {
      asset_count: cumulativeByAsset.length,
      streams_created: totalCumCreated.toString(),
      streams_active: totalCumActive.toString(),
      funded: totalCumFunded.toString(),
      claimed: totalCumClaimed.toString(),
      settled: totalCumSettled.toString(),
      refunded: totalCumRefunded.toString(),
      escrow_remaining: totalCumEscrow.toString(),
      rate_per_second: totalCumRate.toString(),
    },
    cumulative_by_asset: cumulativeByAsset,
  };

  const report = sanitizeReportPayload(rawReport);
  const json = canonicalizeJson(report);
  return { report, json };
}
