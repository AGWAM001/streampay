/**
 * Types and constants for scheduled operator period-summary reports (issue #872).
 */

export const REPORT_SCHEMA = "streampay.operator-period-summary/v1" as const;
export const REPORT_EVENT_NAME = "scheduled_report_ready" as const;

export const REPORT_ID_PATTERN = /^rpt_[0-9a-f]{24}$/;
export const REPORT_FILENAME_PATTERN = /^rpt_[0-9a-f]{24}\.json$/;
export const SCHEDULE_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

export const DEFAULT_LINK_TTL_SECONDS = 900; // 15 minutes
export const MAX_LINK_TTL_SECONDS = 86_400; // 24 hours hard cap
export const DEFAULT_LINK_SKEW_SECONDS = 30;
export const MAX_LINK_SKEW_SECONDS = 300;

export const DEFAULT_REPORT_PERIOD_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MIN_REPORT_PERIOD_MS = 60_000; // 1 minute
export const DEFAULT_REPORT_TICK_MS = 60_000; // 1 minute
export const MIN_REPORT_TICK_MS = 1_000; // 1 second

export const DEFAULT_REPORT_STORAGE_DIR = "./data/reports";
export const DEFAULT_REPORT_MAX_FILES = 100;
export const DEFAULT_REPORT_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_REPORT_MAX_BUCKETS = 10_000;

export const MIN_SIGNING_SECRET_LENGTH = 32;

/**
 * Single generic error response returned for all invalid, expired, tampered,
 * malformed, wrong-report, retired-key, or missing-report download attempts.
 * Never leaks whether a report exists or why verification failed.
 */
export const GENERIC_LINK_ERROR = {
  code: "invalid_or_expired_link",
  error: "report download link is invalid or expired",
} as const;

export interface AssetPeriodSummary {
  asset: string;
  bucket_count: number;
  funded: string;
  claimed: string;
  settled: string;
  refunded: string;
  streams_created: string;
  cancellations: string;
  withdrawals: string;
}

export interface AssetSnapshotSummary {
  asset: string;
  streams_created: string;
  streams_active: string;
  funded: string;
  claimed: string;
  settled: string;
  refunded: string;
  escrow_remaining: string;
  rate_per_second: string;
}

export interface PeriodSummaryReport {
  schema: typeof REPORT_SCHEMA;
  report_id: string;
  schedule_id: string;
  period_start: string;
  period_end: string;
  generated_at: string;
  bucket_ms: number;
  watermark: {
    asset_totals_seq: number;
    asset_totals_ledger: number;
    accrual_buckets_seq: number;
    accrual_buckets_ledger: number;
  };
  period_totals: {
    asset_count: number;
    bucket_count: number;
    funded: string;
    claimed: string;
    settled: string;
    refunded: string;
    streams_created: string;
    cancellations: string;
    withdrawals: string;
  };
  period_by_asset: AssetPeriodSummary[];
  cumulative_totals: {
    asset_count: number;
    streams_created: string;
    streams_active: string;
    funded: string;
    claimed: string;
    settled: string;
    refunded: string;
    escrow_remaining: string;
    rate_per_second: string;
  };
  cumulative_by_asset: AssetSnapshotSummary[];
}

export interface ReportRecord {
  report_id: string;
  idempotency_key: string;
  schedule_id: string;
  period_start_ms: number;
  period_end_ms: number;
  file_name: string;
  size_bytes: number;
  sha256: string;
  created_at_ms: number;
  expires_at_ms: number;
  deleted_at_ms: number | null;
}

export interface ReportConfig {
  enabled: true;
  scheduleId: string;
  periodMs: number;
  tickMs: number;
  baseUrl: string;
  signingSecret: string;
  previousSigningSecret: string | null;
  previousRetireAtMs: number | null;
  rotationOverlapMs: number;
  linkTtlSeconds: number;
  linkSkewSeconds: number;
  storageDir: string;
  maxFiles: number;
  maxBytes: number;
  maxBuckets: number;
}

export interface SignedReportLink {
  url: string;
  reportId: string;
  expiresAtSec: number;
  keyId: string;
  signature: string;
}

export interface LinkVerificationResult {
  valid: boolean;
  /** Internal diagnostic only; never sent to HTTP callers. */
  internalReason?: string;
}

export interface RetentionSummary {
  expiredDeleted: number;
  capDeleted: number;
  remainingFiles: number;
  remainingBytes: number;
}

export interface ReportRunResult {
  outcome: "generated" | "skipped_duplicate" | "failed";
  reportId: string;
  idempotencyKey: string;
  periodStartMs: number;
  periodEndMs: number;
  downloadUrl?: string;
  expiresAtMs?: number;
  sizeBytes?: number;
  error?: string;
}
