/**
 * Metadata persistence, atomic file storage, and bounded retention for
 * scheduled operator reports (issue #872).
 *
 * Security invariants:
 * - Files are always located by internal `report_id` -> `file_name` DB lookup,
 *   never from a user-supplied filesystem path.
 * - Every read, write, and delete validates `file_name` against
 *   `REPORT_FILENAME_PATTERN`, resolves real paths, enforces strict directory
 *   containment inside `storageDir`, and refuses symlinks.
 * - Writes go to a temporary file inside `storageDir` and are atomically
 *   renamed into place, then cleaned up if the surrounding transaction fails.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type Database from "better-sqlite3";
import type { OutboxStore } from "../outbox/store.js";
import {
  REPORT_EVENT_NAME,
  REPORT_FILENAME_PATTERN,
  type ReportRecord,
  type RetentionSummary,
} from "./types.js";
import type { ReportStorageSnapshot } from "./metrics.js";

/**
 * Resolves `fileName` inside `storageDir` and guarantees it stays strictly
 * inside `storageDir` (no traversal, no prefix-collision, no symlinks).
 * Returns `null` if the directory does not exist or the path is unsafe.
 */
export function resolveSafeReportPath(storageDir: string, fileName: string): string | null {
  if (!REPORT_FILENAME_PATTERN.test(fileName)) return null;
  if (!fs.existsSync(storageDir)) return null;

  const realDir = fs.realpathSync(storageDir);
  const candidate = path.resolve(realDir, fileName);
  const prefix = realDir.endsWith(path.sep) ? realDir : realDir + path.sep;
  if (!candidate.startsWith(prefix)) return null;
  // Ensure single path segment below realDir (defense-in-depth).
  if (path.dirname(candidate) !== realDir) return null;
  return candidate;
}

/**
 * Safely deletes a single report file inside `storageDir`. Never follows
 * symlinks and never touches files outside `storageDir` or files not matching
 * `REPORT_FILENAME_PATTERN`.
 */
export function safeDeleteReportFile(storageDir: string, fileName: string): boolean {
  const safePath = resolveSafeReportPath(storageDir, fileName);
  if (!safePath) return false;
  try {
    const stat = fs.lstatSync(safePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    fs.unlinkSync(safePath);
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}

export class ReportStore {
  constructor(private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scheduled_reports (
        report_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        schedule_id TEXT NOT NULL,
        period_start_ms INTEGER NOT NULL,
        period_end_ms INTEGER NOT NULL,
        file_name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        deleted_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_reports_expiry
        ON scheduled_reports(deleted_at_ms, expires_at_ms);
      CREATE INDEX IF NOT EXISTS idx_scheduled_reports_created
        ON scheduled_reports(deleted_at_ms, created_at_ms, report_id);
    `);
  }

  findByIdempotencyKey(idempotencyKey: string): ReportRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM scheduled_reports WHERE idempotency_key = ?")
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    return row ? this.toRecord(row) : undefined;
  }

  findByReportId(reportId: string): ReportRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM scheduled_reports WHERE report_id = ?")
      .get(reportId) as Record<string, unknown> | undefined;
    return row ? this.toRecord(row) : undefined;
  }

  listActive(): ReportRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM scheduled_reports WHERE deleted_at_ms IS NULL ORDER BY created_at_ms ASC, report_id ASC"
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.toRecord(row));
  }

  storageSnapshot(): ReportStorageSnapshot {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS files, COALESCE(SUM(size_bytes), 0) AS bytes FROM scheduled_reports WHERE deleted_at_ms IS NULL"
      )
      .get() as { files: number; bytes: number };
    return { files: Number(row.files), bytes: Number(row.bytes) };
  }

  /**
   * Writes report bytes atomically into `storageDir` via a temp file + rename.
   * Returns the final safe path. Cleans up the temp file on any write failure.
   */
  writeReportFileAtomic(storageDir: string, fileName: string, content: Buffer): string {
    if (!REPORT_FILENAME_PATTERN.test(fileName)) {
      throw new Error(`invalid report filename: ${fileName}`);
    }
    fs.mkdirSync(storageDir, { recursive: true, mode: 0o700 });
    const realDir = fs.realpathSync(storageDir);
    const targetPath = path.resolve(realDir, fileName);
    const prefix = realDir.endsWith(path.sep) ? realDir : realDir + path.sep;
    if (!targetPath.startsWith(prefix) || path.dirname(targetPath) !== realDir) {
      throw new Error("report path escapes storage directory");
    }

    const tmpPath = path.resolve(realDir, `.${fileName}.tmp.${randomBytes(8).toString("hex")}`);
    try {
      fs.writeFileSync(tmpPath, content, { flag: "wx", mode: 0o600 });
      fs.renameSync(tmpPath, targetPath);
      return targetPath;
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        /* best-effort cleanup of temp file */
      }
      throw err;
    }
  }

  /**
   * Reads the exact bytes of a stored report file after validating path
   * containment and verifying it is a regular non-symlink file.
   */
  readReportBytes(storageDir: string, fileName: string): Buffer | null {
    const safePath = resolveSafeReportPath(storageDir, fileName);
    if (!safePath) return null;
    try {
      const stat = fs.lstatSync(safePath);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      return fs.readFileSync(safePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw err;
    }
  }

  /**
   * Atomically persists the report metadata row and enqueues the
   * `scheduled_report_ready` event into the transactional outbox so delivery
   * intents are created in the same SQLite transaction.
   *
   * Returns `true` if inserted, `false` if `idempotency_key` already existed.
   */
  recordAndEnqueue(
    record: Omit<ReportRecord, "deleted_at_ms">,
    outbox: OutboxStore,
    outboxPayload: Record<string, unknown>
  ): boolean {
    return this.db.transaction((): boolean => {
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO scheduled_reports (
             report_id, idempotency_key, schedule_id, period_start_ms, period_end_ms,
             file_name, size_bytes, sha256, created_at_ms, expires_at_ms, deleted_at_ms
           ) VALUES (
             @report_id, @idempotency_key, @schedule_id, @period_start_ms, @period_end_ms,
             @file_name, @size_bytes, @sha256, @created_at_ms, @expires_at_ms, NULL
           )`
        )
        .run(record);
      if (inserted.changes === 0) return false;

      // Synthetic operator event uses ledger = 0 so it never perturbs chain
      // ledger watermarks or reorg retractions (`WHERE ledger > L`).
      outbox.enqueueWithinTransaction({
        id: record.idempotency_key,
        name: REPORT_EVENT_NAME,
        streamId: null,
        ledger: 0,
        ledgerCursor: record.idempotency_key,
        payload: outboxPayload,
      });
      return true;
    }).immediate();
  }

  /**
   * Enforces expiry deletion and storage caps (count + total bytes).
   *
   * 1. Deletes every active report whose expiry (+ skew leeway) has passed.
   * 2. While active count > `maxFiles` or total bytes > `maxBytes`, deletes
   *    the oldest active reports first (`created_at_ms ASC, report_id ASC`).
   * 3. Every file deletion is strictly confined to `storageDir`.
   */
  enforceRetention(
    storageDir: string,
    opts: { nowMs: number; skewMs: number; maxFiles: number; maxBytes: number }
  ): RetentionSummary {
    const { nowMs, skewMs, maxFiles, maxBytes } = opts;
    const markDeleted = this.db.prepare(
      "UPDATE scheduled_reports SET deleted_at_ms = ? WHERE report_id = ? AND deleted_at_ms IS NULL"
    );

    let expiredDeleted = 0;
    const expiredRows = this.db
      .prepare(
        `SELECT * FROM scheduled_reports
         WHERE deleted_at_ms IS NULL AND (expires_at_ms + ?) <= ?
         ORDER BY expires_at_ms ASC, report_id ASC`
      )
      .all(skewMs, nowMs) as Array<Record<string, unknown>>;

    for (const raw of expiredRows) {
      const record = this.toRecord(raw);
      safeDeleteReportFile(storageDir, record.file_name);
      const res = markDeleted.run(nowMs, record.report_id);
      if (res.changes > 0) expiredDeleted += 1;
    }

    let capDeleted = 0;
    const active = this.listActive();
    let totalBytes = active.reduce((sum, r) => sum + r.size_bytes, 0);
    let idx = 0;
    while (idx < active.length && (active.length - idx > maxFiles || totalBytes > maxBytes)) {
      const oldest = active[idx]!;
      safeDeleteReportFile(storageDir, oldest.file_name);
      const res = markDeleted.run(nowMs, oldest.report_id);
      if (res.changes > 0) capDeleted += 1;
      totalBytes -= oldest.size_bytes;
      idx += 1;
    }

    const snap = this.storageSnapshot();
    return {
      expiredDeleted,
      capDeleted,
      remainingFiles: snap.files,
      remainingBytes: snap.bytes,
    };
  }

  private toRecord(row: Record<string, unknown>): ReportRecord {
    return {
      report_id: String(row.report_id),
      idempotency_key: String(row.idempotency_key),
      schedule_id: String(row.schedule_id),
      period_start_ms: Number(row.period_start_ms),
      period_end_ms: Number(row.period_end_ms),
      file_name: String(row.file_name),
      size_bytes: Number(row.size_bytes),
      sha256: String(row.sha256),
      created_at_ms: Number(row.created_at_ms),
      expires_at_ms: Number(row.expires_at_ms),
      deleted_at_ms:
        row.deleted_at_ms === null || row.deleted_at_ms === undefined
          ? null
          : Number(row.deleted_at_ms),
    };
  }
}
