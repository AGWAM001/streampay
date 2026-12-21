/**
 * Prometheus text-exposition metrics for scheduled reports (issue #872).
 * Follows the hand-rolled exposition format used by `outbox/metrics.ts` and
 * `analytics/metrics.ts` (zero extra dependencies).
 */

export type ReportRunOutcome = "generated" | "skipped_duplicate" | "failed";
export type ReportDownloadOutcome = "served" | "rejected";
export type ReportDeleteReason = "expired" | "cap";

export interface ReportStorageSnapshot {
  files: number;
  bytes: number;
}

export class ReportMetrics {
  private readonly runs: Record<ReportRunOutcome, number> = {
    generated: 0,
    skipped_duplicate: 0,
    failed: 0,
  };
  private readonly downloads: Record<ReportDownloadOutcome, number> = {
    served: 0,
    rejected: 0,
  };
  private readonly deletions: Record<ReportDeleteReason, number> = {
    expired: 0,
    cap: 0,
  };

  observeRun(outcome: ReportRunOutcome, n = 1): void {
    this.runs[outcome] += n;
  }

  observeDownload(outcome: ReportDownloadOutcome, n = 1): void {
    this.downloads[outcome] += n;
  }

  observeDeletion(reason: ReportDeleteReason, n = 1): void {
    if (n <= 0) return;
    this.deletions[reason] += n;
  }

  snapshot(): {
    runs: Record<ReportRunOutcome, number>;
    downloads: Record<ReportDownloadOutcome, number>;
    deletions: Record<ReportDeleteReason, number>;
  } {
    return {
      runs: { ...this.runs },
      downloads: { ...this.downloads },
      deletions: { ...this.deletions },
    };
  }

  render(storage: ReportStorageSnapshot): string {
    const lines: string[] = [];
    const push = (help: string, type: string, name: string, samples: Array<[string, number]>) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const [labels, value] of samples) {
        lines.push(`${name}${labels ? `{${labels}}` : ""} ${value}`);
      }
    };

    push("Scheduled report generation runs by outcome.", "counter", "streampay_reports_runs_total", [
      ['outcome="generated"', this.runs.generated],
      ['outcome="skipped_duplicate"', this.runs.skipped_duplicate],
      ['outcome="failed"', this.runs.failed],
    ]);
    push("Scheduled report download requests by outcome.", "counter", "streampay_reports_downloads_total", [
      ['outcome="served"', this.downloads.served],
      ['outcome="rejected"', this.downloads.rejected],
    ]);
    push("Scheduled report files deleted by retention reason.", "counter", "streampay_reports_deleted_total", [
      ['reason="expired"', this.deletions.expired],
      ['reason="cap"', this.deletions.cap],
    ]);
    push("Active scheduled report files currently stored on disk.", "gauge", "streampay_reports_stored_files", [
      ["", storage.files],
    ]);
    push("Total bytes of active scheduled report files currently stored on disk.", "gauge", "streampay_reports_stored_bytes", [
      ["", storage.bytes],
    ]);

    return `${lines.join("\n")}\n`;
  }
}
