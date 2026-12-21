import type Database from "better-sqlite3";
import {
  bucketStart,
  cohortMemberKey,
  cohortPeriodEnd,
  cohortStart,
  emptyDeltas,
  exactMedianBigInt,
  foldEvents,
  type FoldContext,
  type FoldDeltas,
} from "./fold.js";
import {
  ANALYTICS_DIRTY_LEDGER_KEY,
  ANALYTICS_DIRTY_REASON_KEY,
  ANALYTICS_HISTORY_KEY,
  ANALYTICS_HISTORY_VERSION,
  ANALYTICS_HISTORY_START_LEDGER_KEY,
  COHORT_EXPORT_SCHEMA,
  DEFAULT_ANALYTICS_CONFIG,
  DEFAULT_COHORT_PERIODS,
  MAX_COHORT_PERIODS,
  RATE_SCALE,
  VIEW_NAMES,
  type AccrualBucketRow,
  type AddressTotalsRow,
  type AnalyticsConfig,
  type AnalyticsSnapshot,
  type AssetAggregatesRow,
  type AssetTotalsRow,
  type CohortActivityRow,
  type CohortFunnelData,
  type CohortFunnelRow,
  type CohortGranularity,
  type CohortKind,
  type CohortMemberState,
  type CohortRetentionData,
  type CohortRetentionRow,
  type CohortStreamState,
  type GateResult,
  type JournalEvent,
  type JournalSource,
  type PayrollPeriod,
  type PayrollReportRow,
  type ReadGate,
  type RateEventRow,
  type RateLadderRow,
  type RefreshBatch,
  type RefreshStats,
  type Role,
  type Staleness,
  type StreamDim,
  type TemplateAnalyticsResultRow,
  type TemplateTotalsRow,
  type ViewName,
  type Watermark,
} from "./types.js";

/** Counters durable enough to matter: a restart must not launder a rebuild history. */
const COUNTER_KEYS = { rebuilds: "rebuilds", errors: "errors", lastRebuildReason: "last_rebuild_reason", lastError: "last_error" } as const;

type DeltaRow = AddressTotalsRow | AssetTotalsRow | AccrualBucketRow | RateLadderRow | TemplateTotalsRow;

function ceilDiv(value: bigint, divisor: bigint): bigint {
  return (value + divisor - 1n) / divisor;
}

function formatScaledRate(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / RATE_SCALE;
  const places = RATE_SCALE.toString().length - 1;
  const fraction = (absolute % RATE_SCALE).toString().padStart(places, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

const TABLES = {
  address_totals: "analytics_address_totals",
  asset_totals: "analytics_asset_totals",
  accrual_buckets: "analytics_accrual_buckets",
  rate_ladder: "analytics_rate_ladder",
  template_totals: "analytics_template_totals",
  streams: "analytics_streams",
  cohort_retention: "analytics_cohort_retention",
  cohort_funnel: "analytics_cohort_streams",
} as const;
const RATE_EVENTS_TABLE = "analytics_rate_events";
const COHORT_TABLES = {
  members: "analytics_cohort_members",
  streams: "analytics_cohort_streams",
  activity: "analytics_cohort_activity",
  retention: "analytics_cohort_retention",
} as const;
const TEMPLATE_BINDINGS_TABLE = "analytics_template_bindings";
const TEMPLATE_DURATIONS_TABLE = "analytics_template_cancel_durations";

/** Amount columns of each view, in the order the writer accumulates them. */
const MEASURES: Record<keyof typeof TABLES, string[]> = {
  address_totals: ["streams_created", "streams_active", "funded", "claimed", "settled", "refunded", "rate_per_second"],
  asset_totals: ["streams_created", "streams_active", "funded", "claimed", "settled", "refunded", "rate_per_second"],
  accrual_buckets: ["funded", "claimed", "settled", "refunded", "streams_created", "cancellations", "withdrawals"],
  rate_ladder: ["rate_delta", "rate_scaled_delta", "active_delta"],
  template_totals: [
    "instantiations",
    "active_streams",
    "completed_streams",
    "cancelled_streams",
    "funded",
    "claimed",
    "settled",
    "refunded",
  ],
  streams: [],
  cohort_retention: [],
  cohort_funnel: [],
};

const KEYS: Record<keyof typeof TABLES, string[]> = {
  address_totals: ["address", "role", "token"],
  asset_totals: ["token"],
  accrual_buckets: ["token", "bucket_start_ms"],
  rate_ladder: ["token", "bucket_start_ms"],
  template_totals: ["template_id", "template_version", "token"],
  streams: ["stream_id"],
  cohort_retention: ["granularity", "kind", "token", "cohort_start_ms", "period_index"],
  cohort_funnel: ["stream_id"],
};

function formatRatio(numerator: number, denominator: number): string | null {
  if (denominator <= 0) return null;
  const scaled = (BigInt(numerator) * 1_000_000n) / BigInt(denominator);
  const whole = scaled / 1_000_000n;
  const fraction = (scaled % 1_000_000n).toString().padStart(6, "0");
  return `${whole}.${fraction}`;
}

function chunked<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

export interface ForecastPoint {
  bucket_start_ms: number;
  /** Live fixed-point rate at the opening of this response bucket. */
  rate_per_second: string;
  /** What that rate accrues inside this bucket, clipped to the horizon. */
  projected: string;
}

export interface ForecastView {
  token: string;
  /** When the projection was taken, so a stale answer is still readable. */
  at_ms: number;
  horizon_ms: number;
  bucket_ms: number;
  total_projected: string;
  points: ForecastPoint[];
  /** Conservative bound for bucket quantization, fixed-point residue and per-span rounding. */
  max_error_per_bucket: string;
}

export interface AnalyticsOptions {
  config?: Partial<AnalyticsConfig>;
  /** First ledger ingestion will read; it must precede the contract's first event. */
  historyStartLedger?: number;
  /** False only while the operational analytics surface is disabled. */
  certifyHistory?: boolean;
  now?: () => number;
}

/**
 * The materialized side of analytics: journal rows in, view rows out, plus a
 * watermark that says exactly how far the fold got.
 *
 * Both refresh paths share the fold and the writer, and a rebuild folds the
 * whole journal into memory before publishing that result inside one
 * transaction. So a reader sees the previous complete state or the new
 * complete state, never a half-rebuilt one, and a crash at any point leaves
 * the views at a real fold position rather than at an invented one.
 */
export class AnalyticsStore {
  readonly config: AnalyticsConfig;
  private readonly journal: JournalSource;
  private readonly db: Database.Database;
  private readonly now: () => number;
  private batches = 0;
  private eventsApplied = 0;
  private eventsCountedOnly = 0;
  private eventsUnknown = 0;
  private lastBatch: RefreshBatch | null = null;
  private readonly historyReady: boolean;

  constructor(db: Database.Database, journal: JournalSource, options: AnalyticsOptions = {}) {
    this.db = db;
    this.journal = journal;
    this.config = { ...DEFAULT_ANALYTICS_CONFIG, ...(options.config ?? {}) };
    if (!Number.isSafeInteger(this.config.cohortMinSize) || this.config.cohortMinSize < 1) {
      throw new Error("Analytics cohortMinSize must be a positive safe integer");
    }
    this.now = options.now ?? Date.now;

    const tableExists = (table: string): boolean => this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) !== undefined;
    const history = tableExists("analytics_counters")
      ? this.counterText(ANALYTICS_HISTORY_KEY)
      : null;
    const recordedStartLedger = tableExists("analytics_counters")
      ? this.counterText(ANALYTICS_HISTORY_START_LEDGER_KEY)
      : null;
    const existingRows = ["outbox_events", "streams", "events"].reduce((sum, table) => {
      if (!tableExists(table)) return sum;
      const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
      return sum + row.n;
    }, 0);
    const hasIngestState = tableExists("indexer_state") && this.db
      .prepare("SELECT 1 FROM indexer_state LIMIT 1")
      .get() !== undefined;
    const configuredStartLedger = options.historyStartLedger;
    const historyStartLedger = configuredStartLedger ?? 1;
    const certifyHistory = options.certifyHistory !== false;
    if (!Number.isSafeInteger(historyStartLedger) || historyStartLedger < 1) {
      throw new Error("Analytics historyStartLedger must be a positive safe integer");
    }
    if (history !== null && history !== ANALYTICS_HISTORY_VERSION) {
      throw new Error("Analytics history version is newer than this indexer; upgrade the indexer before opening this database");
    }
    if (history !== null) {
      if (recordedStartLedger === null) {
        throw new Error("Analytics complete-history marker has no start ledger; reindex into a fresh database");
      }
      if (!/^\d+$/.test(recordedStartLedger)) {
        throw new Error("Analytics complete-history start ledger must be a positive safe integer");
      }
      const recorded = Number(recordedStartLedger);
      if (!Number.isSafeInteger(recorded) || recorded < 1) {
        throw new Error("Analytics complete-history start ledger must be a positive safe integer");
      }
      if (configuredStartLedger !== undefined && recorded !== configuredStartLedger) {
        throw new Error(
          `Analytics complete-history start ledger ${recorded} does not match configured START_LEDGER ${configuredStartLedger}`
        );
      }
    }
    this.historyReady = history !== null;
    if (history === null && certifyHistory && (tableExists("analytics_watermarks") || existingRows > 0 || hasIngestState)) {
      throw new Error(
        "Analytics requires complete event history, but this database predates the current event subscriptions. " +
        "Reindex into a fresh database before enabling analytics."
      );
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS analytics_address_totals (
        address TEXT NOT NULL, role TEXT NOT NULL, token TEXT NOT NULL,
        streams_created TEXT NOT NULL DEFAULT '0', streams_active TEXT NOT NULL DEFAULT '0',
        funded TEXT NOT NULL DEFAULT '0', claimed TEXT NOT NULL DEFAULT '0',
        settled TEXT NOT NULL DEFAULT '0', refunded TEXT NOT NULL DEFAULT '0',
        rate_per_second TEXT NOT NULL DEFAULT '0', updated_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (address, role, token)
      );
      CREATE TABLE IF NOT EXISTS analytics_asset_totals (
        token TEXT PRIMARY KEY,
        streams_created TEXT NOT NULL DEFAULT '0', streams_active TEXT NOT NULL DEFAULT '0',
        funded TEXT NOT NULL DEFAULT '0', claimed TEXT NOT NULL DEFAULT '0',
        settled TEXT NOT NULL DEFAULT '0', refunded TEXT NOT NULL DEFAULT '0',
        rate_per_second TEXT NOT NULL DEFAULT '0', updated_seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS analytics_accrual_buckets (
        token TEXT NOT NULL, bucket_start_ms INTEGER NOT NULL,
        funded TEXT NOT NULL DEFAULT '0', claimed TEXT NOT NULL DEFAULT '0',
        settled TEXT NOT NULL DEFAULT '0', refunded TEXT NOT NULL DEFAULT '0',
        streams_created TEXT NOT NULL DEFAULT '0', cancellations TEXT NOT NULL DEFAULT '0',
        withdrawals TEXT NOT NULL DEFAULT '0', updated_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (token, bucket_start_ms)
      );
      CREATE TABLE IF NOT EXISTS analytics_rate_ladder (
        token TEXT NOT NULL, bucket_start_ms INTEGER NOT NULL,
        rate_delta TEXT NOT NULL DEFAULT '0',
        rate_scaled_delta TEXT NOT NULL DEFAULT '0',
        active_delta TEXT NOT NULL DEFAULT '0',
        rate_scaled_through_bucket TEXT NOT NULL DEFAULT '0',
        active_through_bucket TEXT NOT NULL DEFAULT '0',
        updated_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (token, bucket_start_ms)
      );
      CREATE TABLE IF NOT EXISTS analytics_rate_events (
        token TEXT NOT NULL, effective_ms INTEGER NOT NULL,
        rate_delta TEXT NOT NULL DEFAULT '0',
        rate_scaled_delta TEXT NOT NULL DEFAULT '0',
        active_delta TEXT NOT NULL DEFAULT '0',
        updated_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (token, effective_ms)
      );
      CREATE TABLE IF NOT EXISTS analytics_streams (
        stream_id TEXT PRIMARY KEY, token TEXT NOT NULL, sender TEXT NOT NULL,
        recipient TEXT NOT NULL, deposit TEXT NOT NULL, claimed TEXT NOT NULL DEFAULT '0',
        start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
        rate_per_second TEXT NOT NULL, status TEXT NOT NULL,
        paused_at_ms INTEGER, visible_from_ms INTEGER NOT NULL DEFAULT 0,
        schedule_json TEXT NOT NULL DEFAULT '[]',
        refund_target TEXT, created_seq INTEGER NOT NULL,
        template_id INTEGER, template_version INTEGER
      );
      CREATE TABLE IF NOT EXISTS analytics_template_totals (
        template_id INTEGER NOT NULL, template_version INTEGER NOT NULL, token TEXT NOT NULL,
        instantiations TEXT NOT NULL DEFAULT '0', active_streams TEXT NOT NULL DEFAULT '0',
        completed_streams TEXT NOT NULL DEFAULT '0', cancelled_streams TEXT NOT NULL DEFAULT '0',
        funded TEXT NOT NULL DEFAULT '0', claimed TEXT NOT NULL DEFAULT '0',
        settled TEXT NOT NULL DEFAULT '0', refunded TEXT NOT NULL DEFAULT '0',
        updated_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (template_id, template_version, token)
      );
      CREATE TABLE IF NOT EXISTS analytics_template_bindings (
        stream_id TEXT PRIMARY KEY, template_id INTEGER NOT NULL, template_version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS analytics_template_cancel_durations (
        template_id INTEGER NOT NULL, template_version INTEGER NOT NULL, token TEXT NOT NULL,
        stream_id TEXT NOT NULL, duration_seconds INTEGER NOT NULL,
        PRIMARY KEY (template_id, template_version, token, stream_id)
      );
      CREATE INDEX IF NOT EXISTS analytics_accrual_time ON analytics_accrual_buckets(bucket_start_ms, token);
      CREATE INDEX IF NOT EXISTS analytics_ladder_time ON analytics_rate_ladder(token, bucket_start_ms);
      CREATE INDEX IF NOT EXISTS analytics_rate_events_time ON analytics_rate_events(token, effective_ms);
      CREATE TABLE IF NOT EXISTS analytics_cohort_members (
        kind TEXT NOT NULL, entity_id TEXT NOT NULL, token TEXT NOT NULL,
        first_activity_ms INTEGER NOT NULL, first_seq INTEGER NOT NULL,
        updated_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (kind, entity_id, token)
      );
      CREATE TABLE IF NOT EXISTS analytics_cohort_streams (
        stream_id TEXT PRIMARY KEY, token TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
        created_ms INTEGER NOT NULL, created_seq INTEGER NOT NULL,
        first_claim_ms INTEGER, first_claim_delay_ms INTEGER,
        deposit TEXT NOT NULL, end_ms INTEGER NOT NULL,
        outcome TEXT NOT NULL, terminal_ms INTEGER,
        last_activity_ms INTEGER NOT NULL, updated_seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS analytics_cohort_activity (
        granularity TEXT NOT NULL, kind TEXT NOT NULL, token TEXT NOT NULL, entity_id TEXT NOT NULL,
        cohort_start_ms INTEGER NOT NULL, period_index INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 0, claiming INTEGER NOT NULL DEFAULT 0,
        updated_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (granularity, kind, token, entity_id, cohort_start_ms, period_index)
      );
      CREATE TABLE IF NOT EXISTS analytics_cohort_retention (
        granularity TEXT NOT NULL, kind TEXT NOT NULL, token TEXT NOT NULL,
        cohort_start_ms INTEGER NOT NULL, period_index INTEGER NOT NULL,
        active_count INTEGER NOT NULL DEFAULT 0, claiming_count INTEGER NOT NULL DEFAULT 0,
        updated_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (granularity, kind, token, cohort_start_ms, period_index)
      );
      CREATE INDEX IF NOT EXISTS analytics_cohort_members_lookup ON analytics_cohort_members(token, kind, first_activity_ms);
      CREATE INDEX IF NOT EXISTS analytics_cohort_streams_lookup ON analytics_cohort_streams(token, created_ms);
      CREATE INDEX IF NOT EXISTS analytics_cohort_retention_lookup ON analytics_cohort_retention(granularity, token, kind, cohort_start_ms);
      CREATE TABLE IF NOT EXISTS analytics_watermarks (
        view TEXT PRIMARY KEY, last_seq INTEGER NOT NULL, last_ledger INTEGER NOT NULL,
        last_event_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS analytics_counters (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    try {
      this.db.exec("ALTER TABLE analytics_streams ADD COLUMN refund_target TEXT;");
    } catch {}
    try {
      this.db.exec("ALTER TABLE analytics_streams ADD COLUMN template_id INTEGER;");
    } catch {}
    try {
      this.db.exec("ALTER TABLE analytics_streams ADD COLUMN template_version INTEGER;");
    } catch {}
    for (const column of ["rate_scaled_through_bucket", "active_through_bucket"]) {
      const columns = this.db.pragma("table_info(analytics_rate_ladder)") as Array<{ name: string }>;
      if (!columns.some((entry) => entry.name === column)) {
        this.db.exec(`ALTER TABLE analytics_rate_ladder ADD COLUMN ${column} TEXT NOT NULL DEFAULT '0'`);
      }
    }
    if (history === null && certifyHistory) {
      this.db
        .prepare("INSERT INTO analytics_counters(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(ANALYTICS_HISTORY_KEY, ANALYTICS_HISTORY_VERSION);
      this.db
        .prepare("INSERT INTO analytics_counters(key,value) VALUES(?,?)")
        .run(ANALYTICS_HISTORY_START_LEDGER_KEY, String(historyStartLedger));
      this.historyReady = true;
    }

    for (const view of VIEW_NAMES) {
      this.db
        .prepare(
          `INSERT INTO analytics_watermarks (view, last_seq, last_ledger, last_event_ms, updated_at_ms) VALUES (?, 0, 0, 0, ?)
           ON CONFLICT(view) DO NOTHING`
        )
        .run(view, this.now());
    }
  }

  // ---------- refresh ----------

  /**
   * Fold up to `maxEvents` journal rows in one write transaction. Measures,
   * dimensions and the watermark commit together, which is what makes the
   * position resumable: the watermark is the only cursor, and it cannot point
   * past rows that were not written. Taking the write lock before reading the
   * cursor also serializes analytics with ingestion and reorg retraction.
   */
  refreshOnce(maxEvents = this.config.batchSize): RefreshBatch | null {
    this.assertHistoryReady();
    const limit = Math.max(1, Math.min(this.config.batchSize, Math.floor(maxEvents)));
    const started = Date.now();
    const batch = this.db.transaction((): RefreshBatch | null => {
      const dirty = this.counterText(ANALYTICS_DIRTY_LEDGER_KEY);
      if (dirty !== null) {
        const reason = `reorg_retracted above ledger ${dirty} (${this.counterText(ANALYTICS_DIRTY_REASON_KEY) ?? "unspecified"})`;
        return this.rebuildLocked(reason, started).batch;
      }

      const fromSeq = this.appliedSeq();
      const events = this.journal.journalAfterSeq(fromSeq, limit);
      if (events.length === 0) return null;
      const context = this.foldContext();
      this.loadDims(context, events);
      this.loadCohortState(context, events);
      foldEvents(context, events);
      const writes = this.writeDeltas(context.deltas);
      this.advanceWatermarks(context.deltas, this.watermarkEventMs(context.deltas));
      return {
        events_read: events.length,
        applied: context.deltas.events_applied,
        counted_only: context.deltas.events_counted_only,
        unknown: context.deltas.events_unknown,
        from_seq: fromSeq,
        to_seq: context.deltas.last_seq,
        duration_ms: Math.max(1, Date.now() - started),
        writes,
      };
    }).immediate();
    if (batch !== null) this.recordBatch(batch);
    return batch;
  }

  /** Fold everything outstanding; bounded so a caller cannot spin forever. */
  drain(limit = 10_000): { batches: number; events_read: number; last_batch: RefreshBatch | null } {
    let batches = 0;
    let eventsRead = 0;
    let last: RefreshBatch | null = null;
    for (let i = 0; i < limit; i += 1) {
      const batch = this.refreshOnce();
      if (batch === null) break;
      batches += 1;
      eventsRead += batch.events_read;
      last = batch;
    }
    return { batches, events_read: eventsRead, last_batch: last };
  }

  /**
   * Re-fold the whole journal and publish the result atomically. The recovery
   * path after a reorg retraction — inverse deltas cannot be derived after the
   * fact — and the operator's answer to "the dashboard looks wrong".
   *
   * The write lock spans the journal read as well as publication. A retraction
   * therefore either precedes the rebuild and is included, or follows it and
   * marks the freshly published views dirty; it cannot be cleared by a rebuild
   * that never saw it.
   */
  rebuild(reason: string): { events_read: number; writes: number; duration_ms: number; batch: RefreshBatch } {
    this.assertHistoryReady();
    const started = Date.now();
    const result = this.db.transaction(() => this.rebuildLocked(reason, started)).immediate();
    this.recordBatch(result.batch);
    return result;
  }

  private rebuildLocked(reason: string, started: number): { events_read: number; writes: number; duration_ms: number; batch: RefreshBatch } {
    const fromSeq = this.appliedSeq();
    const context = this.foldContext();

    let cursor = 0;
    let read = 0;
    let applied = 0;
    let countedOnly = 0;
    let unknown = 0;
    for (;;) {
      const events = this.journal.journalAfterSeq(cursor, this.config.batchSize);
      if (events.length === 0) break;
      read += events.length;
      cursor = events[events.length - 1]!.seq;
      this.loadDims(context, events);
      foldEvents(context, events);
      applied += context.deltas.events_applied;
      countedOnly += context.deltas.events_counted_only;
      unknown += context.deltas.events_unknown;
      context.deltas.events_applied = 0;
      context.deltas.events_counted_only = 0;
      context.deltas.events_unknown = 0;
      if (events.length < this.config.batchSize) break;
    }

    const eventMs = context.deltas.last_seq > 0 ? context.deltas.last_event_ms : this.lastJournalEventMs();
    for (const table of [...Object.values(TABLES), ...Object.values(COHORT_TABLES), RATE_EVENTS_TABLE, TEMPLATE_BINDINGS_TABLE, TEMPLATE_DURATIONS_TABLE]) {
      this.db.exec(`DELETE FROM ${table}`);
    }
    const writes = this.writeDeltas(context.deltas);
    this.advanceWatermarks(context.deltas, eventMs);
    this.bumpCounter(COUNTER_KEYS.rebuilds, 1);
    this.setCounter(COUNTER_KEYS.lastRebuildReason, reason);
    this.db.prepare("DELETE FROM analytics_counters WHERE key IN (?, ?)").run(ANALYTICS_DIRTY_LEDGER_KEY, ANALYTICS_DIRTY_REASON_KEY);

    const batch: RefreshBatch = {
      events_read: read,
      applied,
      counted_only: countedOnly,
      unknown,
      from_seq: fromSeq,
      to_seq: context.deltas.last_seq,
      duration_ms: Math.max(1, Date.now() - started),
      writes,
    };
    return { events_read: read, writes, duration_ms: batch.duration_ms, batch };
  }

  /**
   * A reorg retraction can make rows the fold already applied untrue, so mark
   * the views dirty and rebuild on the next tick. The marker is durable and is
   * written in the retraction transaction by the outbox, so a crash cannot
   * expose the retracted fold as current after restart.
   */
  invalidateAfterLedger(ledger: number, reason: string): void {
    this.db.transaction(() => {
      this.setCounter(ANALYTICS_DIRTY_LEDGER_KEY, String(ledger));
      this.setCounter(ANALYTICS_DIRTY_REASON_KEY, reason);
    })();
  }

  get isDirty(): boolean {
    return this.counterText(ANALYTICS_DIRTY_LEDGER_KEY) !== null;
  }

  private recordBatch(batch: RefreshBatch): void {
    this.batches += 1;
    this.eventsApplied += batch.applied;
    this.eventsCountedOnly += batch.counted_only;
    this.eventsUnknown += batch.unknown;
    this.lastBatch = batch;
  }

  /**
   * Record a failed fold. Deliberately never throws: the most likely reason a
   * refresh failed is the database, and losing the write must not turn into a
   * crash while reporting the loss.
   */
  recordError(err: unknown): void {
    try {
      this.bumpCounter(COUNTER_KEYS.errors, 1);
      this.setCounter(COUNTER_KEYS.lastError, err instanceof Error ? err.message : String(err));
    } catch {
      /* the error is already the reason we are here */
    }
  }

  // ---------- reads ----------

  watermark(view: ViewName): Watermark {
    return this.db.transaction(() => {
      const row = this.db
        .prepare("SELECT view, last_seq, last_ledger, last_event_ms, updated_at_ms FROM analytics_watermarks WHERE view = ?")
        .get(view) as Record<string, unknown> | undefined;
      const rows = this.count(TABLES[view]);
      if (!row) {
        return { view, last_seq: 0, last_ledger: 0, last_event_ms: 0, updated_at_ms: this.now(), rows };
      }
      return {
        view,
        last_seq: Number(row.last_seq),
        last_ledger: Number(row.last_ledger),
        last_event_ms: Number(row.last_event_ms),
        updated_at_ms: Number(row.updated_at_ms),
        rows,
      };
    }).deferred();
  }

  staleness(view: ViewName): Staleness {
    return this.db.transaction(() => {
      const mark = this.watermark(view);
      const tip = this.journal.journalTip();
      const lagEvents = Math.max(0, tip.seq - mark.last_seq);
      const eventMs = mark.last_seq > 0 ? mark.last_event_ms : tip.seq > 0 ? this.lastJournalEventMs() : 0;
      const lagMs = eventMs > 0 ? Math.max(0, this.now() - eventMs) : 0;
      const dirty = this.isDirty;
      return {
        watermark_event_ms: mark.last_event_ms,
        watermark_ledger: mark.last_ledger,
        watermark_seq: mark.last_seq,
        journal_seq: tip.seq,
        lag_events: lagEvents,
        lag_ms: lagMs,
        slo_ms: this.config.sloMs,
        in_slo: !dirty && lagMs <= this.config.sloMs && lagEvents <= this.config.batchSize,
        dirty,
      };
    }).deferred();
  }

  /**
   * Read through a freshness gate: the caller names the ledger it will accept
   * (or a maximum journal lag) and how long it may wait. The reader never
   * refreshes — it blocks on the writer's progress, which is the point: a
   * dashboard must not render a portfolio that is mid-fold.
   */
  async readGated<T>(view: ViewName, gate: ReadGate, read: () => T): Promise<GateResult<T>> {
    this.assertHistoryReady();
    const waitMs = Math.max(0, Math.min(gate.waitMs ?? 0, this.config.maxWaitMs));
    const started = Date.now();
    for (;;) {
      const snapshot = this.db.transaction(() => {
        const staleness = this.staleness(view);
        const satisfied = this.gateSatisfied(staleness, gate);
        return { staleness, satisfied, data: satisfied ? read() : undefined };
      })();
      if (snapshot.satisfied) {
        return { ok: true, data: snapshot.data, staleness: snapshot.staleness, waited_ms: Date.now() - started };
      }
      if (Date.now() - started >= waitMs) {
        return { ok: false, staleness: snapshot.staleness, waited_ms: Date.now() - started, reason: "waited_out" };
      }
      const remaining = waitMs - (Date.now() - started);
      await this.sleep(Math.max(1, Math.min(this.config.waitPollMs, remaining)));
    }
  }

  private gateSatisfied(staleness: Staleness, gate: ReadGate): boolean {
    if (this.isDirty) return false;
    if (gate.minLedger !== undefined && staleness.watermark_ledger < gate.minLedger) return false;
    if (gate.maxLagEvents !== undefined && staleness.lag_events > gate.maxLagEvents) return false;
    return true;
  }

  readAddress(address: string, options: { role?: Role; token?: string } = {}): AddressTotalsRow[] {
    const clauses = ["address = @address"];
    const params: Record<string, unknown> = { address };
    if (options.role) {
      clauses.push("role = @role");
      params.role = options.role;
    }
    if (options.token) {
      clauses.push("token = @token");
      params.token = options.token;
    }
    const rows = this.db
      .prepare(`SELECT * FROM ${TABLES.address_totals} WHERE ${clauses.join(" AND ")} ORDER BY token ASC, role ASC`)
      .all(params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.toAddress(row));
  }

  readAsset(token?: string): Array<AssetTotalsRow & { escrow_remaining: bigint }> {
    const rows = (
      token
        ? this.db.prepare(`SELECT * FROM ${TABLES.asset_totals} WHERE token = ?`).all(token)
        : this.db.prepare(`SELECT * FROM ${TABLES.asset_totals} ORDER BY token ASC`).all()
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => this.toAsset(row));
  }

  readBuckets(options: { token?: string; fromMs?: number; toMs?: number; limit?: number } = {}): AccrualBucketRow[] {
    const clauses: string[] = [];
    const params: Record<string, unknown> = { limit: options.limit ?? 500 };
    if (options.token) {
      clauses.push("token = @token");
      params.token = options.token;
    }
    if (options.fromMs !== undefined) {
      clauses.push("bucket_start_ms >= @fromMs");
      params.fromMs = options.fromMs;
    }
    if (options.toMs !== undefined) {
      clauses.push("bucket_start_ms <= @toMs");
      params.toMs = options.toMs;
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM ${TABLES.accrual_buckets} ${where} ORDER BY bucket_start_ms ASC, token ASC LIMIT @limit`)
      .all(params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      token: String(row.token),
      bucket_start_ms: Number(row.bucket_start_ms),
      funded: BigInt(String(row.funded)),
      claimed: BigInt(String(row.claimed)),
      settled: BigInt(String(row.settled)),
      refunded: BigInt(String(row.refunded)),
      streams_created: BigInt(String(row.streams_created)),
      cancellations: BigInt(String(row.cancellations)),
      withdrawals: BigInt(String(row.withdrawals)),
    }));
  }


  /**
   * Per-asset volume and claim aggregates over a window (#866), summed from
   * the accrual buckets the fold already maintains — no parallel pipeline,
   * so replay/out-of-order behaviour is exactly the fold's idempotency.
   * The window is bucket-aligned: a bucket counts when its start falls in
   * `[fromMs, toMs]`, with `fromMs` floored to its bucket start so a window
   * opening mid-bucket still includes that bucket's flows. Amounts are
   * summed as BigInt in process, never through SQL numeric affinity, and
   * assets are never combined. A requested token with no buckets in the
   * window answers a zero row, not an error; an asset with claims but no
   * creations in the window is counted, not dropped.
   */
  readAssetAggregates(options: { token?: string; fromMs?: number; toMs?: number } = {}): AssetAggregatesRow[] {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (options.token) {
      clauses.push("token = @token");
      params.token = options.token;
    }
    if (options.fromMs !== undefined) {
      clauses.push("bucket_start_ms >= @fromMs");
      params.fromMs = bucketStart(options.fromMs, this.config.bucketMs);
    }
    if (options.toMs !== undefined) {
      clauses.push("bucket_start_ms <= @toMs");
      params.toMs = options.toMs;
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM ${TABLES.accrual_buckets} ${where} ORDER BY token ASC, bucket_start_ms ASC`)
      .all(params) as Array<Record<string, unknown>>;

    const byToken = new Map<string, AssetAggregatesRow>();
    const rowFor = (token: string): AssetAggregatesRow => {
      const existing = byToken.get(token);
      if (existing) return existing;
      const row: AssetAggregatesRow = {
        token,
        streams_created: 0n,
        funded_volume: 0n,
        claim_count: 0n,
        claimed_volume: 0n,
        cancellations: 0n,
        streams_active: 0n,
        settled_volume: 0n,
        refunded_volume: 0n,
      };
      byToken.set(token, row);
      return row;
    };
    for (const row of rows) {
      const aggregate = rowFor(String(row.token));
      aggregate.streams_created += BigInt(String(row.streams_created));
      aggregate.funded_volume += BigInt(String(row.funded));
      aggregate.claim_count += BigInt(String(row.withdrawals));
      aggregate.claimed_volume += BigInt(String(row.claimed));
      aggregate.cancellations += BigInt(String(row.cancellations));
      aggregate.settled_volume += BigInt(String(row.settled));
      aggregate.refunded_volume += BigInt(String(row.refunded));
    }
    if (options.token) rowFor(options.token);
    // Active count is current state, not a window flow: read it from
    // asset_totals for every asset in the result.
    const activeRows = this.db
      .prepare(`SELECT token, streams_active FROM ${TABLES.asset_totals}`)
      .all() as Array<Record<string, unknown>>;
    for (const row of activeRows) {
      const aggregate = byToken.get(String(row.token));
      if (aggregate) aggregate.streams_active = BigInt(String(row.streams_active));
    }
    return [...byToken.values()].sort((a, b) => (a.token < b.token ? -1 : a.token > b.token ? 1 : 0));
  }

  /**
   * Aggregates accrual buckets into UTC pay-period totals grouped by (token, period).
   * Never sums across distinct assets server-side.
   */
  readPayrollReport(
    options: { token?: string; fromMs?: number; toMs?: number; period?: PayrollPeriod } = {}
  ): PayrollReportRow[] {
    const period: PayrollPeriod = options.period ?? "month";
    const buckets = this.readBuckets({
      token: options.token,
      fromMs: options.fromMs,
      toMs: options.toMs,
      limit: 100_000,
    });

    const grouped = new Map<string, PayrollReportRow>();
    for (const b of buckets) {
      const { startMs, endMs } = utcPeriodBounds(b.bucket_start_ms, period);
      const key = `${b.token}:${startMs}`;
      let entry = grouped.get(key);
      if (!entry) {
        entry = {
          token: b.token,
          period,
          period_start_ms: startMs,
          period_end_ms: endMs,
          period_start_utc: new Date(startMs).toISOString(),
          period_end_utc: new Date(endMs).toISOString(),
          timezone: "UTC",
          funded: 0n,
          claimed: 0n,
          refunded: 0n,
          streams_created: 0n,
        };
        grouped.set(key, entry);
      }
      entry.funded += b.funded;
      entry.claimed += b.claimed;
      entry.refunded += b.refunded;
      entry.streams_created += b.streams_created;
    }

    return [...grouped.values()].sort(
      (a, b) => a.period_start_ms - b.period_start_ms || a.token.localeCompare(b.token)
    );
  }

  /**
   * Read per-(template_id, template_version, token) adoption & outcome aggregates.
   * Enforces small-cohort suppression (`cohortMinSize`): cohorts below the threshold
   * return an explicit suppression marker instead of counts or zeroes.
   */
  readTemplates(options: { templateId?: number; templateVersion?: number; token?: string } = {}): TemplateAnalyticsResultRow[] {
    this.assertHistoryReady();
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (options.templateId !== undefined) {
      clauses.push("template_id = @templateId");
      params.templateId = options.templateId;
    }
    if (options.templateVersion !== undefined) {
      clauses.push("template_version = @templateVersion");
      params.templateVersion = options.templateVersion;
    }
    if (options.token !== undefined) {
      clauses.push("token = @token");
      params.token = options.token;
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM ${TABLES.template_totals} ${where} ORDER BY template_id ASC, template_version ASC, token ASC`
      )
      .all(params) as Array<Record<string, unknown>>;

    const minCohort = Math.max(1, this.config.cohortMinSize);
    const durationStmt = this.db.prepare(
      `SELECT duration_seconds FROM ${TEMPLATE_DURATIONS_TABLE}
       WHERE template_id = ? AND template_version = ? AND token = ?
       ORDER BY duration_seconds ASC`
    );

    return rows.map((row) => {
      const template_id = Number(row.template_id);
      const template_version = Number(row.template_version);
      const token = String(row.token);
      const instantiations = BigInt(String(row.instantiations));

      if (instantiations < BigInt(minCohort)) {
        return {
          template_id,
          template_version,
          token,
          suppressed: true as const,
          suppression_reason: "cohort_below_threshold" as const,
          min_cohort_size: minCohort,
        };
      }

      const durations = (
        durationStmt.all(template_id, template_version, token) as Array<{ duration_seconds: number }>
      ).map((d) => Number(d.duration_seconds));

      let median_duration_to_cancel_seconds: number | null = null;
      if (durations.length > 0) {
        const mid = Math.floor(durations.length / 2);
        median_duration_to_cancel_seconds =
          durations.length % 2 === 1
            ? durations[mid]!
            : Math.floor((durations[mid - 1]! + durations[mid]!) / 2);
      }

      return {
        template_id,
        template_version,
        token,
        suppressed: false as const,
        instantiations,
        active_streams: BigInt(String(row.active_streams)),
        completed_streams: BigInt(String(row.completed_streams)),
        cancelled_streams: BigInt(String(row.cancelled_streams)),
        funded: BigInt(String(row.funded)),
        claimed: BigInt(String(row.claimed)),
        settled: BigInt(String(row.settled)),
        refunded: BigInt(String(row.refunded)),
        median_duration_to_cancel_seconds,
      };
    });
  }

  /**
   * First-activity cohort retention matrix. Reads only materialized cohort
   * tables; young (incomplete) period cells are flagged and left null instead
   * of reporting a misleading zero, and small cohorts are suppressed.
   */
  readCohortRetention(options: {
    granularity: CohortGranularity;
    token?: string;
    kind?: CohortKind;
    periods?: number;
  }): CohortRetentionData {
    const granularity = options.granularity;
    const periods = Math.max(
      1,
      Math.min(MAX_COHORT_PERIODS, Math.floor(options.periods ?? DEFAULT_COHORT_PERIODS)),
    );
    const clauses = ["granularity = ?"];
    const params: unknown[] = [granularity];
    if (options.token) {
      clauses.push("token = ?");
      params.push(options.token);
    }
    if (options.kind) {
      clauses.push("kind = ?");
      params.push(options.kind);
    }
    const aggregate = this.db
      .prepare(
        `SELECT token, kind, cohort_start_ms, period_index, active_count, claiming_count
         FROM ${COHORT_TABLES.retention} WHERE ${clauses.join(" AND ")}
         ORDER BY cohort_start_ms ASC, token ASC, kind ASC, period_index ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    type Cohort = {
      token: string;
      kind: CohortKind;
      cohort_start_ms: number;
      cells: Map<number, { active: number; claiming: number }>;
    };
    const cohorts = new Map<string, Cohort>();
    for (const row of aggregate) {
      const token = String(row.token);
      const kind = String(row.kind) as CohortKind;
      const cohortStartMs = Number(row.cohort_start_ms);
      const key = `${token}|${kind}|${cohortStartMs}`;
      let cohort = cohorts.get(key);
      if (!cohort) {
        cohort = { token, kind, cohort_start_ms: cohortStartMs, cells: new Map() };
        cohorts.set(key, cohort);
      }
      cohort.cells.set(Number(row.period_index), {
        active: Number(row.active_count),
        claiming: Number(row.claiming_count),
      });
    }

    const asOf = this.cohortAsOfMs();
    const minSize = this.config.cohortMinSize;
    const out: CohortRetentionRow[] = [];
    const ordered = [...cohorts.values()].sort((left, right) =>
      left.cohort_start_ms - right.cohort_start_ms ||
      left.token.localeCompare(right.token) ||
      left.kind.localeCompare(right.kind),
    );
    for (const cohort of ordered) {
      const size = cohort.cells.get(0)?.active ?? 0;
      const suppressed = size < minSize;
      for (let periodIndex = 0; periodIndex < periods; periodIndex += 1) {
        const partial = asOf < cohortPeriodEnd(cohort.cohort_start_ms, granularity, periodIndex);
        const base = {
          granularity,
          kind: cohort.kind,
          token: cohort.token,
          cohort_start_ms: cohort.cohort_start_ms,
          period_index: periodIndex,
          partial_period: partial,
        };
        if (suppressed) {
          out.push({
            ...base,
            cohort_size: null,
            active_count: null,
            claiming_count: null,
            active_rate: null,
            claiming_rate: null,
            suppressed: true,
          });
        } else if (partial) {
          out.push({
            ...base,
            cohort_size: size,
            active_count: null,
            claiming_count: null,
            active_rate: null,
            claiming_rate: null,
            suppressed: false,
          });
        } else {
          const cell = cohort.cells.get(periodIndex);
          const active = cell?.active ?? 0;
          const claiming = cell?.claiming ?? 0;
          out.push({
            ...base,
            cohort_size: size,
            active_count: active,
            claiming_count: claiming,
            active_rate: formatRatio(active, size),
            claiming_rate: formatRatio(claiming, size),
            suppressed: false,
          });
        }
      }
    }
    return {
      schema_version: COHORT_EXPORT_SCHEMA,
      granularity,
      token: options.token ?? null,
      kind: options.kind ?? null,
      as_of_ms: asOf,
      min_cohort_size: minSize,
      periods,
      cohorts: ordered.length,
      rows: out,
    };
  }

  /**
   * Stream lifecycle funnel by first-activity cohort: created -> first claim ->
   * completed/cancelled/expired, exact median time-to-first-claim, completion
   * and cancellation rates. Reads only materialized cohort stream facts.
   */
  readCohortFunnel(options: {
    granularity: CohortGranularity;
    token?: string;
  }): CohortFunnelData {
    const granularity = options.granularity;
    const params: unknown[] = [];
    let where = "";
    if (options.token) {
      where = "WHERE token = ?";
      params.push(options.token);
    }
    const streamRows = this.db
      .prepare(`SELECT * FROM ${COHORT_TABLES.streams} ${where} ORDER BY created_ms ASC, stream_id ASC`)
      .all(...params) as Array<Record<string, unknown>>;

    type Group = { token: string; cohort_start_ms: number; streams: CohortStreamState[] };
    const groups = new Map<string, Group>();
    for (const row of streamRows) {
      const state = this.toCohortStream(row);
      const cohortStartMs = cohortStart(state.created_ms, granularity);
      const key = `${state.token}|${cohortStartMs}`;
      let group = groups.get(key);
      if (!group) {
        group = { token: state.token, cohort_start_ms: cohortStartMs, streams: [] };
        groups.set(key, group);
      }
      group.streams.push(state);
    }

    const asOf = this.cohortAsOfMs();
    const minSize = this.config.cohortMinSize;
    const out: CohortFunnelRow[] = [];
    const ordered = [...groups.values()].sort((left, right) =>
      left.cohort_start_ms - right.cohort_start_ms || left.token.localeCompare(right.token),
    );
    for (const group of ordered) {
      const created = group.streams.length;
      const suppressed = created < minSize;
      const partial = asOf < cohortPeriodEnd(group.cohort_start_ms, granularity, 0);
      const base = {
        granularity,
        token: group.token,
        cohort_start_ms: group.cohort_start_ms,
        partial_period: partial,
      };
      if (suppressed) {
        out.push({
          ...base,
          cohort_size: null,
          streams_created: null,
          streams_first_claimed: null,
          streams_completed: null,
          streams_cancelled: null,
          streams_expired: null,
          streams_active: null,
          conversion_created_to_first_claim: null,
          conversion_first_claim_to_completed: null,
          completion_rate: null,
          cancellation_rate: null,
          median_time_to_first_claim_ms: null,
          suppressed: true,
        });
        continue;
      }
      const firstClaimed = group.streams.filter((stream) => stream.first_claim_ms !== null).length;
      const completed = group.streams.filter((stream) => stream.outcome === "completed").length;
      const cancelled = group.streams.filter((stream) => stream.outcome === "cancelled").length;
      const expired = group.streams.filter(
        (stream) => stream.outcome === "active" && stream.end_ms <= asOf,
      ).length;
      const active = group.streams.filter(
        (stream) => stream.outcome === "active" && stream.end_ms > asOf,
      ).length;
      const delays = group.streams
        .filter((stream) => stream.first_claim_delay_ms !== null)
        .map((stream) => BigInt(stream.first_claim_delay_ms as number));
      out.push({
        ...base,
        cohort_size: created,
        streams_created: created,
        streams_first_claimed: firstClaimed,
        streams_completed: completed,
        streams_cancelled: cancelled,
        streams_expired: expired,
        streams_active: active,
        conversion_created_to_first_claim: formatRatio(firstClaimed, created),
        conversion_first_claim_to_completed: formatRatio(completed, firstClaimed),
        completion_rate: formatRatio(completed, created),
        cancellation_rate: formatRatio(cancelled, created),
        median_time_to_first_claim_ms: exactMedianBigInt(delays),
        suppressed: false,
      });
    }
    return {
      schema_version: COHORT_EXPORT_SCHEMA,
      granularity,
      token: options.token ?? null,
      as_of_ms: asOf,
      min_cohort_size: minSize,
      cohorts: ordered.length,
      rows: out,
    };
  }

  private cohortAsOfMs(): number {
    const row = this.db
      .prepare("SELECT last_event_ms FROM analytics_watermarks WHERE view = 'cohort_funnel'")
      .get() as { last_event_ms: number } | undefined;
    return Number(row?.last_event_ms ?? 0);
  }

  /**
   * Forecast from cumulative bucket state plus exact effective-time changes.
   * Historical work is one indexed lookup; only the current bucket and requested
   * horizon are scanned, and same-bucket changes are integrated as real spans.
   */

  /**
   * Forecast from cumulative bucket state plus exact effective-time changes.
   * Historical work is one indexed lookup; only the current bucket and requested
   * horizon are scanned, and same-bucket changes are integrated as real spans.
   */
  forecast(options: { token: string; atMs: number; horizonMs: number }): ForecastView {
    this.assertHistoryReady();
    const { token, atMs, horizonMs } = options;
    const bucketMs = this.config.bucketMs;
    const startBucket = bucketStart(atMs, bucketMs);
    const history = this.db
      .prepare(
        `SELECT rate_scaled_through_bucket, active_through_bucket FROM ${TABLES.rate_ladder}
         WHERE token = ? AND bucket_start_ms < ? ORDER BY bucket_start_ms DESC LIMIT 1`
      )
      .get(token, startBucket) as { rate_scaled_through_bucket: string; active_through_bucket: string } | undefined;
    let rate = BigInt(history?.rate_scaled_through_bucket ?? "0");
    let active = BigInt(history?.active_through_bucket ?? "0");
    const current = this.db
      .prepare(
        `SELECT effective_ms, rate_scaled_delta, active_delta FROM ${RATE_EVENTS_TABLE}
         WHERE token = ? AND effective_ms >= ? AND effective_ms <= ? ORDER BY effective_ms ASC`
      )
      .all(token, startBucket, atMs) as Array<{ effective_ms: number; rate_scaled_delta: string; active_delta: string }>;
    for (const row of current) {
      rate += BigInt(row.rate_scaled_delta);
      active += BigInt(row.active_delta);
    }

    const endMs = atMs + horizonMs;
    const future = this.db
      .prepare(
        `SELECT effective_ms, rate_scaled_delta, active_delta FROM ${RATE_EVENTS_TABLE}
         WHERE token = ? AND effective_ms > ? AND effective_ms < ? ORDER BY effective_ms ASC`
      )
      .all(token, atMs, endMs) as Array<{ effective_ms: number; rate_scaled_delta: string; active_delta: string }>;
    const points: ForecastPoint[] = [];
    const magnitude = (value: bigint): bigint => value < 0n ? -value : value;
    let total = 0n;
    let maxError = 0n;
    let cursorMs = atMs;
    let index = 0;
    while (cursorMs < endMs) {
      while (index < future.length && future[index]!.effective_ms <= cursorMs) {
        rate += BigInt(future[index]!.rate_scaled_delta);
        active += BigInt(future[index]!.active_delta);
        index += 1;
      }
      const responseBucket = bucketStart(cursorMs, bucketMs);
      const bucketEnd = Math.min(responseBucket + bucketMs, endMs);
      const openingRate = rate > 0n ? rate : 0n;
      let projected = 0n;
      let bucketError = 0n;
      let spanCursor = cursorMs;
      while (spanCursor < bucketEnd) {
        while (index < future.length && future[index]!.effective_ms <= spanCursor) {
          rate += BigInt(future[index]!.rate_scaled_delta);
          active += BigInt(future[index]!.active_delta);
          index += 1;
        }
        const spanEnd = Math.min(future[index]?.effective_ms ?? bucketEnd, bucketEnd);
        const durationSeconds = BigInt(Math.floor(spanEnd / 1000) - Math.floor(spanCursor / 1000));
        const live = rate > 0n ? rate : 0n;
        const peak = magnitude(rate);
        const peakActive = active > 0n ? active : 0n;
        projected += (live * durationSeconds) / RATE_SCALE;
        bucketError += ceilDiv(peak * durationSeconds, RATE_SCALE)
          + peakActive * (1n + ceilDiv(durationSeconds, RATE_SCALE))
          + 1n;
        spanCursor = spanEnd;
      }
      if (bucketEnd > cursorMs) {
        points.push({
          bucket_start_ms: responseBucket,
          rate_per_second: formatScaledRate(openingRate),
          projected: String(projected),
        });
        total += projected;
      }
      if (bucketError > maxError) maxError = bucketError;
      cursorMs = bucketEnd;
    }

    return {
      token,
      at_ms: atMs,
      horizon_ms: horizonMs,
      bucket_ms: bucketMs,
      total_projected: String(total),
      points,
      max_error_per_bucket: String(maxError),
    };
  }

  stats(): RefreshStats {
    return this.db.transaction(() => {
      const mark = this.watermark("asset_totals");
      const tip = this.journal.journalTip();
      const last = this.lastBatch;
      const eventMs = mark.last_seq > 0 ? mark.last_event_ms : tip.seq > 0 ? this.lastJournalEventMs() : 0;
      return {
        batches: this.batches,
        events_applied: this.eventsApplied,
        events_counted_only: this.eventsCountedOnly,
        events_skipped_unknown: this.eventsUnknown,
        rebuilds: this.counter(COUNTER_KEYS.rebuilds),
        last_rebuild_reason: this.counterText(COUNTER_KEYS.lastRebuildReason),
        last_batch: last,
        watermark_seq: mark.last_seq,
        watermark_ledger: mark.last_ledger,
        journal_seq: tip.seq,
        lag_events: Math.max(0, tip.seq - mark.last_seq),
        lag_ms: eventMs > 0 ? Math.max(0, this.now() - eventMs) : 0,
        events_per_second: last !== null && last.duration_ms > 0 ? Math.round((last.events_read * 1000) / last.duration_ms) : 0,
        errors: this.counter(COUNTER_KEYS.errors),
        last_error: this.counterText(COUNTER_KEYS.lastError),
      };
    }).deferred();
  }

  /** Everything the exposition needs, from one committed SQLite snapshot. */
  snapshot(): AnalyticsSnapshot {
    return this.db.transaction(() => {
      const views = VIEW_NAMES.map((view) => ({ view, watermark: this.watermark(view), staleness: this.staleness(view) }));
      return {
        views,
        stats: this.stats(),
        journal_seq: this.journal.journalTip().seq,
        slo_ms: this.config.sloMs,
        budget_eps: this.config.throughputBudgetPerSecond,
        history_ready: this.historyReady,
        dirty: this.isDirty,
      };
    }).deferred();
  }

  /** Journal source for audit-grade statements (#829). */
  statementJournal(): JournalSource {
    return this.journal;
  }

  appliedSeq(): number {
    const row = this.db.prepare("SELECT last_seq FROM analytics_watermarks WHERE view = 'asset_totals'").get() as
      | { last_seq: number }
      | undefined;
    return row?.last_seq ?? 0;
  }

  private count(table: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    return row.n;
  }

  /** The dimension rows the fold carries, for parity assertions and debugging. */
  readDims(): StreamDim[] {
    const rows = this.db.prepare(`SELECT * FROM ${TABLES.streams} ORDER BY created_seq ASC`).all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.toDim(row));
  }

  // ---------- internals ----------

  private assertHistoryReady(): void {
    if (!this.historyReady) {
      throw new Error("Analytics history is not certified; configure START_LEDGER before the contract's first event and reindex a fresh database");
    }
  }

  private foldContext(): FoldContext {
    return { bucketMs: this.config.bucketMs, deltas: emptyDeltas() };
  }

  private lastJournalEventMs(): number {
    const row = this.journal.journalAfterSeq(this.journal.journalTip().seq - 1, 1)[0];
    return row ? Date.parse(row.ledger_closed_at) || 0 : 0;
  }

  private watermarkEventMs(deltas: FoldDeltas): number {
    if (deltas.last_event_ms > 0) return deltas.last_event_ms;
    return this.lastJournalEventMs();
  }

  /** Load persisted cohort members/streams this batch touches, so first-activity cohorts stay stable across batches. */
  private loadCohortState(context: FoldContext, events: JournalEvent[]): void {
    if (events.length === 0) return;
    const streamIds = new Set<string>();
    const addresses = new Set<string>();
    const collectStrings = (value: unknown): void => {
      if (typeof value === "string") {
        if (value.length > 0 && value.length <= 128) addresses.add(value);
      } else if (Array.isArray(value)) {
        for (const item of value) collectStrings(item);
      } else if (value !== null && typeof value === "object") {
        for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item);
      }
    };
    for (const event of events) {
      if (event.stream_id) streamIds.add(event.stream_id);
      const payloadStream = event.payload["stream_id"];
      if (typeof payloadStream === "string" || typeof payloadStream === "number") {
        streamIds.add(String(payloadStream));
      }
      collectStrings(event.payload);
    }
    for (const dim of context.deltas.dims.values()) {
      addresses.add(dim.sender);
      addresses.add(dim.recipient);
      if (dim.refund_target) addresses.add(dim.refund_target);
    }
    for (const chunk of chunked([...streamIds], 400)) {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = this.db
        .prepare(`SELECT * FROM ${COHORT_TABLES.streams} WHERE stream_id IN (${placeholders})`)
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const state = this.toCohortStream(row);
        if (!context.deltas.cohortStreams.has(state.stream_id)) {
          context.deltas.cohortStreams.set(state.stream_id, state);
        }
      }
    }
    for (const chunk of chunked([...addresses], 400)) {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = this.db
        .prepare(`SELECT * FROM ${COHORT_TABLES.members} WHERE entity_id IN (${placeholders})`)
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const state = this.toCohortMember(row);
        const key = cohortMemberKey(state.kind, state.entity_id, state.token);
        if (!context.deltas.cohortMembers.has(key)) {
          context.deltas.cohortMembers.set(key, state);
        }
      }
    }
  }

  private writeCohortDeltas(deltas: FoldDeltas): number {
    let writes = 0;
    for (const key of deltas.cohortMemberTouched) {
      const member = deltas.cohortMembers.get(key);
      if (!member) continue;
      const result = this.db
        .prepare(
          `INSERT INTO ${COHORT_TABLES.members} (kind, entity_id, token, first_activity_ms, first_seq, updated_seq)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(kind, entity_id, token) DO NOTHING`,
        )
        .run(member.kind, member.entity_id, member.token, member.first_activity_ms, member.first_seq, deltas.last_seq);
      if (result.changes > 0) writes += 1;
    }
    for (const streamId of deltas.cohortStreamTouched) {
      const state = deltas.cohortStreams.get(streamId);
      if (!state) continue;
      this.db
        .prepare(
          `INSERT INTO ${COHORT_TABLES.streams}
           (stream_id, token, sender, recipient, created_ms, created_seq, first_claim_ms, first_claim_delay_ms,
            deposit, end_ms, outcome, terminal_ms, last_activity_ms, updated_seq)
           VALUES (@stream_id, @token, @sender, @recipient, @created_ms, @created_seq, @first_claim_ms, @first_claim_delay_ms,
            @deposit, @end_ms, @outcome, @terminal_ms, @last_activity_ms, @updated_seq)
           ON CONFLICT(stream_id) DO UPDATE SET
             token = excluded.token, sender = excluded.sender, recipient = excluded.recipient,
             first_claim_ms = excluded.first_claim_ms, first_claim_delay_ms = excluded.first_claim_delay_ms,
             deposit = excluded.deposit, end_ms = excluded.end_ms, outcome = excluded.outcome,
             terminal_ms = excluded.terminal_ms, last_activity_ms = excluded.last_activity_ms,
             updated_seq = excluded.updated_seq`,
        )
        .run({
          stream_id: state.stream_id,
          token: state.token,
          sender: state.sender,
          recipient: state.recipient,
          created_ms: state.created_ms,
          created_seq: state.created_seq,
          first_claim_ms: state.first_claim_ms,
          first_claim_delay_ms: state.first_claim_delay_ms,
          deposit: String(state.deposit),
          end_ms: state.end_ms,
          outcome: state.outcome,
          terminal_ms: state.terminal_ms,
          last_activity_ms: state.last_activity_ms,
          updated_seq: deltas.last_seq,
        });
      writes += 1;
    }
    for (const row of deltas.cohortActivity.values()) {
      writes += this.writeCohortActivity(row, deltas.last_seq);
    }
    return writes;
  }

  private writeCohortActivity(row: CohortActivityRow, seq: number): number {
    const existing = this.db
      .prepare(
        `SELECT active, claiming FROM ${COHORT_TABLES.activity}
         WHERE granularity = ? AND kind = ? AND token = ? AND entity_id = ? AND cohort_start_ms = ? AND period_index = ?`,
      )
      .get(
        row.granularity,
        row.kind,
        row.token,
        row.entity_id,
        row.cohort_start_ms,
        row.period_index,
      ) as { active: number; claiming: number } | undefined;
    const oldActive = existing ? Number(existing.active) === 1 : false;
    const oldClaiming = existing ? Number(existing.claiming) === 1 : false;
    const active = oldActive || row.active;
    const claiming = oldClaiming || row.claiming;
    if (active === oldActive && claiming === oldClaiming) return 0;
    this.db
      .prepare(
        `INSERT INTO ${COHORT_TABLES.activity}
         (granularity, kind, token, entity_id, cohort_start_ms, period_index, active, claiming, updated_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(granularity, kind, token, entity_id, cohort_start_ms, period_index) DO UPDATE SET
           active = excluded.active, claiming = excluded.claiming, updated_seq = excluded.updated_seq`,
      )
      .run(
        row.granularity,
        row.kind,
        row.token,
        row.entity_id,
        row.cohort_start_ms,
        row.period_index,
        active ? 1 : 0,
        claiming ? 1 : 0,
        seq,
      );
    const activeDelta = (active ? 1 : 0) - (oldActive ? 1 : 0);
    const claimingDelta = (claiming ? 1 : 0) - (oldClaiming ? 1 : 0);
    this.db
      .prepare(
        `INSERT INTO ${COHORT_TABLES.retention}
         (granularity, kind, token, cohort_start_ms, period_index, active_count, claiming_count, updated_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(granularity, kind, token, cohort_start_ms, period_index) DO UPDATE SET
           active_count = active_count + excluded.active_count,
           claiming_count = claiming_count + excluded.claiming_count,
           updated_seq = excluded.updated_seq`,
      )
      .run(
        row.granularity,
        row.kind,
        row.token,
        row.cohort_start_ms,
        row.period_index,
        activeDelta,
        claimingDelta,
        seq,
      );
    return 2;
  }

  private toCohortMember(row: Record<string, unknown>): CohortMemberState {
    return {
      kind: String(row.kind) as CohortMemberState["kind"],
      entity_id: String(row.entity_id),
      token: String(row.token),
      first_activity_ms: Number(row.first_activity_ms),
      first_seq: Number(row.first_seq),
    };
  }

  private toCohortStream(row: Record<string, unknown>): CohortStreamState {
    return {
      stream_id: String(row.stream_id),
      token: String(row.token),
      sender: String(row.sender),
      recipient: String(row.recipient),
      created_ms: Number(row.created_ms),
      created_seq: Number(row.created_seq),
      first_claim_ms: row.first_claim_ms === null || row.first_claim_ms === undefined ? null : Number(row.first_claim_ms),
      first_claim_delay_ms:
        row.first_claim_delay_ms === null || row.first_claim_delay_ms === undefined
          ? null
          : Number(row.first_claim_delay_ms),
      deposit: BigInt(String(row.deposit)),
      end_ms: Number(row.end_ms),
      outcome: String(row.outcome) as CohortStreamState["outcome"],
      terminal_ms: row.terminal_ms === null || row.terminal_ms === undefined ? null : Number(row.terminal_ms),
      last_activity_ms: Number(row.last_activity_ms),
    };
  }

  /** Load the dimensions this batch reads. Streams already folded are left alone. */
  private loadDims(context: FoldContext, events: JournalEvent[]): void {
    if (events.length === 0) return;
    const ids = [
      ...new Set(
        events
          .map((event) => {
            if (event.stream_id) return event.stream_id;
            const raw = event.payload?.["stream_id"];
            return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : typeof raw === "number" ? String(raw) : null;
          })
          .filter((id): id is string => id !== null)
      ),
    ];
    const dimIds = ids.filter((id) => !context.deltas.dims.has(id));
    if (dimIds.length > 0) {
      const params: Record<string, unknown> = {};
      const placeholders = dimIds.map((id, i) => {
        params[`id${i}`] = id;
        return `@id${i}`;
      });
      const rows = this.db
        .prepare(`SELECT * FROM ${TABLES.streams} WHERE stream_id IN (${placeholders.join(",")})`)
        .all(params) as Array<Record<string, unknown>>;
      for (const row of rows) context.deltas.dims.set(String(row.stream_id), this.toDim(row));
    }

    const bindingIds = ids.filter((id) => !context.deltas.templateBindings.has(id));
    if (bindingIds.length > 0) {
      const params: Record<string, unknown> = {};
      const placeholders = bindingIds.map((id, i) => {
        params[`bid${i}`] = id;
        return `@bid${i}`;
      });
      const bindingRows = this.db
        .prepare(`SELECT stream_id, template_id, template_version FROM ${TEMPLATE_BINDINGS_TABLE} WHERE stream_id IN (${placeholders.join(",")})`)
        .all(params) as Array<{ stream_id: string; template_id: number; template_version: number }>;
      for (const row of bindingRows) {
        context.deltas.templateBindings.set(String(row.stream_id), {
          template_id: Number(row.template_id),
          template_version: Number(row.template_version),
        });
      }
    }
  }

  /** Write one batch's deltas; returns the number of row writes. */
  private writeDeltas(deltas: FoldDeltas): number {
    const groups: Array<[keyof typeof TABLES, Iterable<DeltaRow>]> = [
      ["address_totals", deltas.address.values()],
      ["asset_totals", deltas.asset.values()],
      ["accrual_buckets", deltas.bucket.values()],
      ["rate_ladder", deltas.ladder.values()],
      ["template_totals", deltas.templateTotals.values()],
    ];
    let writes = 0;
    for (const [view, rows] of groups) {
      for (const row of rows) {
        this.accumulate(view, row, deltas.last_seq);
        writes += 1;
      }
    }
    for (const dur of deltas.templateCancelDurations) {
      this.db
        .prepare(
          `INSERT INTO ${TEMPLATE_DURATIONS_TABLE} (template_id, template_version, token, stream_id, duration_seconds)
           VALUES (@template_id, @template_version, @token, @stream_id, @duration_seconds)
           ON CONFLICT(template_id, template_version, token, stream_id) DO UPDATE SET duration_seconds = excluded.duration_seconds`
        )
        .run(dur);
      writes += 1;
    }
    for (const streamId of deltas.templateBindingsConsumed) {
      this.db.prepare(`DELETE FROM ${TEMPLATE_BINDINGS_TABLE} WHERE stream_id = ?`).run(streamId);
      writes += 1;
    }
    for (const [streamId, binding] of deltas.templateBindings) {
      this.db
        .prepare(
          `INSERT INTO ${TEMPLATE_BINDINGS_TABLE} (stream_id, template_id, template_version)
           VALUES (?, ?, ?)
           ON CONFLICT(stream_id) DO UPDATE SET template_id = excluded.template_id, template_version = excluded.template_version`
        )
        .run(streamId, binding.template_id, binding.template_version);
      writes += 1;
    }
    const affectedLadders = new Map<string, number>();
    const touchLadder = (token: string, bucket: number): void => {
      const previous = affectedLadders.get(token);
      if (previous === undefined || bucket < previous) affectedLadders.set(token, bucket);
    };
    for (const row of deltas.rateEvents.values()) {
      this.accumulateRateEvent(row, deltas.last_seq);
      touchLadder(row.token, bucketStart(row.effective_ms, this.config.bucketMs));
      writes += 1;
    }
    for (const row of deltas.ladder.values()) touchLadder(row.token, row.bucket_start_ms);
    for (const [token, fromBucket] of affectedLadders) {
      writes += this.recomputeLadderSuffix(token, fromBucket, deltas.last_seq);
    }
    for (const streamId of deltas.dimClosed) {
      this.db.prepare(`DELETE FROM ${TABLES.streams} WHERE stream_id = ?`).run(streamId);
      writes += 1;
    }
    for (const streamId of deltas.dimTouched) {
      if (deltas.dimClosed.has(streamId)) continue;
      const dim = deltas.dims.get(streamId);
      if (dim === undefined) continue;
      this.upsertDim(dim);
      writes += 1;
    }
    writes += this.writeCohortDeltas(deltas);
    return writes;
  }

  private accumulateRateEvent(row: RateEventRow, seq: number): void {
    const current = this.db
      .prepare(`SELECT rate_delta, rate_scaled_delta, active_delta FROM ${RATE_EVENTS_TABLE} WHERE token = ? AND effective_ms = ?`)
      .get(row.token, row.effective_ms) as Record<string, unknown> | undefined;
    const next = {
      token: row.token,
      effective_ms: row.effective_ms,
      rate_delta: String(BigInt(String(current?.rate_delta ?? "0")) + row.rate_delta),
      rate_scaled_delta: String(BigInt(String(current?.rate_scaled_delta ?? "0")) + row.rate_scaled_delta),
      active_delta: String(BigInt(String(current?.active_delta ?? "0")) + row.active_delta),
      updated_seq: seq,
    };
    this.db
      .prepare(
        `INSERT INTO ${RATE_EVENTS_TABLE} (token, effective_ms, rate_delta, rate_scaled_delta, active_delta, updated_seq)
         VALUES (@token, @effective_ms, @rate_delta, @rate_scaled_delta, @active_delta, @updated_seq)
         ON CONFLICT(token, effective_ms) DO UPDATE SET rate_delta = @rate_delta,
           rate_scaled_delta = @rate_scaled_delta, active_delta = @active_delta, updated_seq = @updated_seq`
      )
      .run(next);
  }

  private recomputeLadderSuffix(token: string, fromBucket: number, seq: number): number {
    const previous = this.db
      .prepare(
        `SELECT rate_scaled_through_bucket, active_through_bucket FROM ${TABLES.rate_ladder}
         WHERE token = ? AND bucket_start_ms < ? ORDER BY bucket_start_ms DESC LIMIT 1`
      )
      .get(token, fromBucket) as Record<string, unknown> | undefined;
    let rate = BigInt(String(previous?.rate_scaled_through_bucket ?? "0"));
    let active = BigInt(String(previous?.active_through_bucket ?? "0"));
    const rows = this.db
      .prepare(
        `SELECT bucket_start_ms, rate_scaled_delta, active_delta FROM ${TABLES.rate_ladder}
         WHERE token = ? AND bucket_start_ms >= ? ORDER BY bucket_start_ms ASC`
      )
      .all(token, fromBucket) as Array<Record<string, unknown>>;
    const update = this.db.prepare(
      `UPDATE ${TABLES.rate_ladder} SET rate_scaled_through_bucket = ?, active_through_bucket = ?, updated_seq = ?
       WHERE token = ? AND bucket_start_ms = ?`
    );
    for (const row of rows) {
      rate += BigInt(String(row.rate_scaled_delta));
      active += BigInt(String(row.active_delta));
      update.run(String(rate), String(active), seq, token, Number(row.bucket_start_ms));
    }
    return rows.length;
  }

  /**
   * Add a delta to a materialized row. Amounts are decimal strings and the
   * addition happens in BigInt, not in SQLite: `TEXT + TEXT` coerces to a float
   * and silently drops the low digits of an i128, which is precisely the error
   * a payments dashboard must not make.
   */
  private accumulate(view: keyof typeof TABLES, row: DeltaRow, seq: number): void {
    const table = TABLES[view];
    const keys = KEYS[view];
    const measures = MEASURES[view];
    const where = keys.map((key) => `${key} = @${key}`).join(" AND ");
    const record = row as unknown as Record<string, unknown>;
    const current = this.db
      .prepare(`SELECT ${measures.join(", ")} FROM ${table} WHERE ${where}`)
      .get(record) as Record<string, unknown> | undefined;

    const next: Record<string, unknown> = {};
    for (const key of keys) next[key] = record[key];
    for (const measure of measures) {
      const before = BigInt(String(current?.[measure] ?? "0"));
      const delta = BigInt(String(record[measure] ?? "0"));
      next[measure] = String(before + delta);
    }
    next.updated_seq = seq;

    const columns = [...keys, ...measures, "updated_seq"];
    this.db
      .prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((column) => `@${column}`).join(", ")})
         ON CONFLICT (${keys.join(", ")}) DO UPDATE SET ${[...measures, "updated_seq"].map((column) => `${column} = @${column}`).join(", ")}`
      )
      .run(next);
  }

  private upsertDim(dim: StreamDim): void {
    this.db
      .prepare(
        `INSERT INTO ${TABLES.streams}
         (stream_id, token, sender, recipient, deposit, claimed, start_ms, end_ms, rate_per_second, status, paused_at_ms, visible_from_ms, schedule_json, refund_target, created_seq, template_id, template_version)
         VALUES (@stream_id, @token, @sender, @recipient, @deposit, @claimed, @start_ms, @end_ms, @rate_per_second, @status, @paused_at_ms, @visible_from_ms, @schedule_json, @refund_target, @created_seq, @template_id, @template_version)
         ON CONFLICT(stream_id) DO UPDATE SET token = excluded.token, sender = excluded.sender, recipient = excluded.recipient,
           deposit = excluded.deposit, claimed = excluded.claimed, start_ms = excluded.start_ms, end_ms = excluded.end_ms,
           rate_per_second = excluded.rate_per_second, status = excluded.status, paused_at_ms = excluded.paused_at_ms,
           visible_from_ms = excluded.visible_from_ms,
           schedule_json = excluded.schedule_json, refund_target = excluded.refund_target,
           template_id = excluded.template_id, template_version = excluded.template_version`
      )
      .run({
        stream_id: dim.stream_id,
        token: dim.token,
        sender: dim.sender,
        recipient: dim.recipient,
        deposit: String(dim.deposit),
        claimed: String(dim.claimed),
        start_ms: dim.start_ms,
        end_ms: dim.end_ms,
        rate_per_second: String(dim.rate_per_second),
        status: dim.status,
        paused_at_ms: dim.paused_at_ms,
        visible_from_ms: dim.visible_from_ms,
        schedule_json: JSON.stringify(dim.segments.map((segment) => ({
          start_ms: segment.start_ms,
          end_ms: segment.end_ms,
          allocation: String(segment.allocation),
          basis_seconds: String(segment.basis_seconds),
        }))),
        refund_target: dim.refund_target,
        created_seq: dim.created_seq,
        template_id: dim.template_id ?? null,
        template_version: dim.template_version ?? null,
      });
  }

  private advanceWatermarks(deltas: { last_seq: number; last_ledger: number; last_event_ms: number }, eventMs: number): void {
    const at = this.now();
    for (const view of VIEW_NAMES) {
      this.db
        .prepare(
          `INSERT INTO analytics_watermarks (view, last_seq, last_ledger, last_event_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(view) DO UPDATE SET last_seq = excluded.last_seq, last_ledger = excluded.last_ledger,
             last_event_ms = excluded.last_event_ms, updated_at_ms = excluded.updated_at_ms`
        )
        .run(view, deltas.last_seq, deltas.last_ledger, eventMs, at);
    }
  }

  private bumpCounter(key: string, by: number): void {
    this.setCounter(key, String(this.counter(key) + by));
  }

  private setCounter(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO analytics_counters(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(key, value);
  }

  private counter(key: string): number {
    const row = this.db.prepare("SELECT value FROM analytics_counters WHERE key = ?").get(key) as { value: string } | undefined;
    return Number(row?.value ?? "0") || 0;
  }

  private counterText(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM analytics_counters WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  private toAddress(row: Record<string, unknown>): AddressTotalsRow {
    return {
      address: String(row.address),
      role: String(row.role) as Role,
      token: String(row.token),
      streams_created: BigInt(String(row.streams_created)),
      streams_active: BigInt(String(row.streams_active)),
      funded: BigInt(String(row.funded)),
      claimed: BigInt(String(row.claimed)),
      settled: BigInt(String(row.settled)),
      refunded: BigInt(String(row.refunded)),
      rate_per_second: BigInt(String(row.rate_per_second)),
    };
  }

  private toAsset(row: Record<string, unknown>): AssetTotalsRow & { escrow_remaining: bigint } {
    const funded = BigInt(String(row.funded));
    const claimed = BigInt(String(row.claimed));
    const settled = BigInt(String(row.settled));
    const refunded = BigInt(String(row.refunded));
    return {
      token: String(row.token),
      streams_created: BigInt(String(row.streams_created)),
      streams_active: BigInt(String(row.streams_active)),
      funded,
      claimed,
      settled,
      refunded,
      rate_per_second: BigInt(String(row.rate_per_second)),
      escrow_remaining: funded - claimed - settled - refunded,
    };
  }

  private toDim(row: Record<string, unknown>): StreamDim {
    const segments = JSON.parse(String(row.schedule_json ?? "[]")) as Array<Record<string, unknown>>;
    return {
      stream_id: String(row.stream_id),
      token: String(row.token),
      sender: String(row.sender),
      recipient: String(row.recipient),
      deposit: BigInt(String(row.deposit)),
      claimed: BigInt(String(row.claimed)),
      start_ms: Number(row.start_ms),
      end_ms: Number(row.end_ms),
      rate_per_second: BigInt(String(row.rate_per_second)),
      status: String(row.status) as StreamDim["status"],
      paused_at_ms: row.paused_at_ms === null || row.paused_at_ms === undefined ? null : Number(row.paused_at_ms),
      visible_from_ms: Number(row.visible_from_ms ?? 0),
      segments: segments.map((segment) => ({
        start_ms: Number(segment.start_ms),
        end_ms: Number(segment.end_ms),
        allocation: BigInt(String(segment.allocation)),
        basis_seconds: BigInt(String(segment.basis_seconds)),
      })),
      refund_target: row.refund_target === null || row.refund_target === undefined ? null : String(row.refund_target),
      created_seq: Number(row.created_seq),
      template_id: row.template_id === null || row.template_id === undefined ? null : Number(row.template_id),
      template_version: row.template_version === null || row.template_version === undefined ? null : Number(row.template_version),
    };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export function utcPeriodBounds(
  timestampMs: number,
  period: PayrollPeriod
): { startMs: number; endMs: number } {
  const d = new Date(timestampMs);
  if (period === "day") {
    const startMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return { startMs, endMs: startMs + 86_400_000 };
  }
  if (period === "week") {
    const dayOfWeek = (d.getUTCDay() + 6) % 7; // Monday = 0
    const startMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dayOfWeek);
    return { startMs, endMs: startMs + 7 * 86_400_000 };
  }
  const startMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const endMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { startMs, endMs };
}
