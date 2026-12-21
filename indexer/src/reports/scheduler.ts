/**
 * Scheduled operator report runner (issue #872).
 *
 * - Aligns reporting periods to `periodMs` boundaries.
 * - Uses a deterministic idempotency key per `(scheduleId, periodStartMs, periodEndMs)`
 *   so restarts or overlapping runs never create a second report or a second
 *   outbox delivery.
 * - On mid-run failure: leaves no partial file, enqueues no outbox event,
 *   logs the sanitized error, increments the failure metric, and keeps the
 *   next scheduled run unaffected.
 * - Runs retention cleanup on every tick (expired files + count/byte caps).
 */

import { createHash } from "node:crypto";
import type { AnalyticsStore } from "../analytics/store.js";
import type { OutboxStore } from "../outbox/store.js";
import { sanitizeError } from "../privacy.js";
import { generatePeriodSummaryReport, type GenerateReportInput, type GeneratedReport } from "./generator.js";
import { signReportLink, type ReportLinkKeyring } from "./links.js";
import type { ReportMetrics } from "./metrics.js";
import { safeDeleteReportFile, type ReportStore } from "./store.js";
import {
  REPORT_EVENT_NAME,
  type ReportConfig,
  type ReportRunResult,
  type RetentionSummary,
} from "./types.js";

export function idempotencyKeyForPeriod(
  scheduleId: string,
  periodStartMs: number,
  periodEndMs: number
): string {
  return `report:${scheduleId}:${periodStartMs}:${periodEndMs}`;
}

export function reportIdForKey(idempotencyKey: string): string {
  const hash = createHash("sha256").update(idempotencyKey, "utf8").digest("hex").slice(0, 24);
  return `rpt_${hash}`;
}

export function completedPeriodAt(nowMs: number, periodMs: number): { periodStartMs: number; periodEndMs: number } {
  const periodEndMs = Math.floor(nowMs / periodMs) * periodMs;
  const periodStartMs = periodEndMs - periodMs;
  return { periodStartMs, periodEndMs };
}

export interface ReportSchedulerDeps {
  config: ReportConfig;
  analytics: AnalyticsStore;
  outbox: OutboxStore;
  reports: ReportStore;
  keyring: ReportLinkKeyring;
  metrics: ReportMetrics;
  now?: () => number;
  logError?: (message: string) => void;
  /** Optional seam for testing mid-run generation failures. */
  generate?: (analytics: AnalyticsStore, input: GenerateReportInput) => GeneratedReport;
}

export class ReportScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly now: () => number;
  private readonly logError: (message: string) => void;
  private readonly generate: (analytics: AnalyticsStore, input: GenerateReportInput) => GeneratedReport;

  constructor(private readonly deps: ReportSchedulerDeps) {
    this.now = deps.now ?? Date.now;
    this.logError = deps.logError ?? ((msg) => console.error(msg));
    this.generate = deps.generate ?? generatePeriodSummaryReport;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick();
    }, this.deps.config.tickMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  /**
   * Executes one non-reentrant scheduler cycle:
   * 1. Retires expired signing keys and deletes expired/over-cap report files.
   * 2. Generates and enqueues the report for the most recently completed period
   *    (if not already generated).
   * 3. Re-applies retention caps after adding the new report.
   */
  tick(atMs: number = this.now()): { run: ReportRunResult | null; retention: RetentionSummary } | null {
    if (this.running) return null;
    this.running = true;
    try {
      this.deps.keyring.retireExpired(atMs);
      const beforeRetention = this.enforceRetention(atMs);
      const { periodStartMs, periodEndMs } = completedPeriodAt(atMs, this.deps.config.periodMs);
      const run =
        periodStartMs >= 0 ? this.runForPeriod(periodStartMs, periodEndMs, atMs) : null;
      const afterRetention = this.enforceRetention(atMs);
      return {
        run,
        retention: {
          expiredDeleted: beforeRetention.expiredDeleted + afterRetention.expiredDeleted,
          capDeleted: beforeRetention.capDeleted + afterRetention.capDeleted,
          remainingFiles: afterRetention.remainingFiles,
          remainingBytes: afterRetention.remainingBytes,
        },
      };
    } finally {
      this.running = false;
    }
  }

  enforceRetention(atMs: number = this.now()): RetentionSummary {
    const summary = this.deps.reports.enforceRetention(this.deps.config.storageDir, {
      nowMs: atMs,
      skewMs: this.deps.config.linkSkewSeconds * 1000,
      maxFiles: this.deps.config.maxFiles,
      maxBytes: this.deps.config.maxBytes,
    });
    this.deps.metrics.observeDeletion("expired", summary.expiredDeleted);
    this.deps.metrics.observeDeletion("cap", summary.capDeleted);
    return summary;
  }

  /**
   * Generates a report for `[periodStartMs, periodEndMs)` and enqueues its
   * signed expiring download link into the outbox. Idempotent on
   * `(scheduleId, periodStartMs, periodEndMs)`.
   */
  runForPeriod(
    periodStartMs: number,
    periodEndMs: number,
    atMs: number = this.now()
  ): ReportRunResult {
    const { config, analytics, outbox, reports, keyring, metrics } = this.deps;
    const idempotencyKey = idempotencyKeyForPeriod(config.scheduleId, periodStartMs, periodEndMs);
    const reportId = reportIdForKey(idempotencyKey);

    const existing = reports.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      metrics.observeRun("skipped_duplicate");
      return {
        outcome: "skipped_duplicate",
        reportId: existing.report_id,
        idempotencyKey,
        periodStartMs,
        periodEndMs,
      };
    }

    const fileName = `${reportId}.json`;
    let wroteFile = false;

    try {
      const { json } = this.generate(analytics, {
        reportId,
        scheduleId: config.scheduleId,
        periodStartMs,
        periodEndMs,
        generatedAtMs: atMs,
        maxBuckets: config.maxBuckets,
      });

      const bytes = Buffer.from(json, "utf8");
      const sha256 = createHash("sha256").update(bytes).digest("hex");

      reports.writeReportFileAtomic(config.storageDir, fileName, bytes);
      wroteFile = true;

      const signed = signReportLink({
        baseUrl: config.baseUrl,
        reportId,
        ttlSeconds: config.linkTtlSeconds,
        keyring,
        nowMs: atMs,
      });
      const expiresAtMs = signed.expiresAtSec * 1000;

      const outboxPayload = {
        event: REPORT_EVENT_NAME,
        report_id: reportId,
        schedule_id: config.scheduleId,
        format: "json",
        period_start: new Date(periodStartMs).toISOString(),
        period_end: new Date(periodEndMs).toISOString(),
        download_url: signed.url,
        expires_at: new Date(expiresAtMs).toISOString(),
        sha256,
        size_bytes: bytes.byteLength,
      };

      const inserted = reports.recordAndEnqueue(
        {
          report_id: reportId,
          idempotency_key: idempotencyKey,
          schedule_id: config.scheduleId,
          period_start_ms: periodStartMs,
          period_end_ms: periodEndMs,
          file_name: fileName,
          size_bytes: bytes.byteLength,
          sha256,
          created_at_ms: atMs,
          expires_at_ms: expiresAtMs,
        },
        outbox,
        outboxPayload
      );

      if (!inserted) {
        // Concurrent insert won the race; do not leave our extra write around.
        metrics.observeRun("skipped_duplicate");
        return {
          outcome: "skipped_duplicate",
          reportId,
          idempotencyKey,
          periodStartMs,
          periodEndMs,
        };
      }

      metrics.observeRun("generated");
      return {
        outcome: "generated",
        reportId,
        idempotencyKey,
        periodStartMs,
        periodEndMs,
        downloadUrl: signed.url,
        expiresAtMs,
        sizeBytes: bytes.byteLength,
      };
    } catch (err: unknown) {
      if (wroteFile) {
        try {
          safeDeleteReportFile(config.storageDir, fileName);
        } catch {
          /* best-effort cleanup so no orphan file remains */
        }
      }
      const message = sanitizeError(err);
      this.logError(`[reports] generation failed for ${idempotencyKey}: ${message}`);
      metrics.observeRun("failed");
      return {
        outcome: "failed",
        reportId,
        idempotencyKey,
        periodStartMs,
        periodEndMs,
        error: message,
      };
    }
  }
}
