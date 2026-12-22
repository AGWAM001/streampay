import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { DecodedEvent } from "../types.js";
import { ANALYTICS_DIRTY_LEDGER_KEY, ANALYTICS_DIRTY_REASON_KEY } from "../analytics/types.js";
import type {
  OutboxConsumer,
  OutboxConsumerKind,
  OutboxEventRow,
  OutboxIntent,
  OutboxReplayPage,
  OutboxStats,
  OutboxState,
  JournalRow,
  RetractResult,
} from "./types.js";

const OUTBOX_STATES: readonly OutboxState[] = ["pending", "in_flight", "delivered", "dead"];

export interface NewOutboxEvent {
  id: string;
  name: string;
  /** null for the events the registry declares no stream for. */
  streamId: string | null;
  ledger: number;
  ledgerCursor: string;
  payload: Record<string, unknown>;
}

export class OutboxStore {
  private readonly insertEvent;
  private readonly selectActiveConsumers;
  private readonly insertIntent;

  constructor(private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS outbox_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT NOT NULL UNIQUE,
        event_id TEXT NOT NULL,
        stream_id TEXT,
        name TEXT NOT NULL,
        ledger INTEGER NOT NULL,
        ledger_cursor TEXT NOT NULL,
        payload TEXT NOT NULL,
        ingested_at TEXT NOT NULL,
        retracted_at TEXT,
        retract_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_events_stream_seq ON outbox_events(stream_id, seq);
      CREATE INDEX IF NOT EXISTS idx_outbox_events_ledger ON outbox_events(ledger);

      CREATE TABLE IF NOT EXISTS outbox_consumers (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('push', 'pull')),
        url TEXT,
        secret TEXT,
        max_attempts INTEGER NOT NULL DEFAULT 8,
        rate_limit_per_sec REAL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox_intents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT NOT NULL UNIQUE,
        consumer_id TEXT NOT NULL,
        event_seq INTEGER NOT NULL REFERENCES outbox_events(seq),
        event_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'in_flight', 'delivered', 'dead')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        claimed_at INTEGER,
        claim_token TEXT,
        delivered_at TEXT,
        dead_reason TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_intents_due ON outbox_intents(state, consumer_id, next_retry_at, id);
      CREATE INDEX IF NOT EXISTS idx_outbox_intents_event ON outbox_intents(event_seq);

      -- DLQ inspector (#891): per-attempt history and operator audit trail.
      -- Additive only; history rows never carry payloads or secrets, just
      -- the (already stored) last-error text the dispatcher recorded.
      CREATE TABLE IF NOT EXISTS outbox_attempt_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        intent_id INTEGER NOT NULL,
        cycle INTEGER NOT NULL DEFAULT 0,
        attempt INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_attempt_history_intent
        ON outbox_attempt_history(intent_id, id);
      CREATE TABLE IF NOT EXISTS outbox_dlq_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    // Additive DLQ columns for databases created before #891.
    const intentColumns = new Set(
      (this.db.pragma("table_info(outbox_intents)") as Array<{ name: string }>).map((c) => c.name)
    );
    if (!intentColumns.has("dead_at")) {
      this.db.exec("ALTER TABLE outbox_intents ADD COLUMN dead_at TEXT");
    }
    if (!intentColumns.has("dead_cycles")) {
      this.db.exec("ALTER TABLE outbox_intents ADD COLUMN dead_cycles INTEGER NOT NULL DEFAULT 0");
    }

    this.insertEvent = this.db.prepare(
      `INSERT OR IGNORE INTO outbox_events
       (idempotency_key, event_id, stream_id, name, ledger, ledger_cursor, payload, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    this.selectActiveConsumers = this.db.prepare(
      "SELECT * FROM outbox_consumers WHERE status = 'active' ORDER BY created_at ASC, id ASC"
    );
    this.insertIntent = this.db.prepare(
      `INSERT OR IGNORE INTO outbox_intents
       (idempotency_key, consumer_id, event_seq, event_id, state, next_retry_at, created_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`
    );
  }

  /**
   * MUST be called inside the caller's ingestion transaction: writes the
   * event journal row and one delivery intent per active consumer atomically.
   */
  enqueueWithinTransaction(event: NewOutboxEvent): void {
    const now = new Date().toISOString();
    const inserted = this.insertEvent.run(
      event.id,
      event.id,
      event.streamId,
      event.name,
      event.ledger,
      event.ledgerCursor,
      JSON.stringify(event.payload, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
      now
    );
    if (inserted.changes === 0) return;

    const seq = Number(inserted.lastInsertRowid);
    const nowMs = Date.now();
    for (const consumer of this.listConsumers()) {
      // Pull consumers replay from the journal itself via the cursor endpoint;
      // only push channels get delivery-intent rows.
      if (consumer.status !== "active" || consumer.kind !== "push") continue;
      this.insertIntent.run(
        `${consumer.id}:${event.id}`,
        consumer.id,
        seq,
        event.id,
        nowMs,
        now
      );
    }
  }

  createConsumer(params: {
    id?: string;
    kind: OutboxConsumerKind;
    url?: string | null;
    secret?: string | null;
    max_attempts?: number;
    rate_limit_per_sec?: number | null;
  }): OutboxConsumer {
    const id = params.id ?? `obc_${randomBytes(8).toString("hex")}`;
    const existing = this.db.prepare("SELECT id FROM outbox_consumers WHERE id = ?").get(id);
    if (existing) throw new Error(`outbox consumer ${id} already exists`);
    if (params.kind === "push" && !params.url) throw new Error("push consumers require a url");
    const consumer: OutboxConsumer = {
      id,
      kind: params.kind,
      url: params.kind === "push" ? String(params.url) : null,
      secret: params.secret ?? null,
      max_attempts: Math.max(1, Math.floor(params.max_attempts ?? 8)),
      rate_limit_per_sec: params.rate_limit_per_sec ?? null,
      status: "active",
      created_at: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO outbox_consumers (id, kind, url, secret, max_attempts, rate_limit_per_sec, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        consumer.id,
        consumer.kind,
        consumer.url,
        consumer.secret,
        consumer.max_attempts,
        consumer.rate_limit_per_sec,
        consumer.status,
        consumer.created_at
      );
    return consumer;
  }

  getConsumer(id: string): OutboxConsumer | undefined {
    const row = this.db.prepare("SELECT * FROM outbox_consumers WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.toConsumer(row) : undefined;
  }

  listConsumers(): OutboxConsumer[] {
    const rows = this.db
      .prepare("SELECT * FROM outbox_consumers ORDER BY created_at ASC, id ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.toConsumer(r));
  }

  setConsumerStatus(id: string, status: "active" | "disabled"): boolean {
    const res = this.db.prepare("UPDATE outbox_consumers SET status = ? WHERE id = ?").run(status, id);
    return res.changes > 0;
  }

  deleteConsumer(id: string): boolean {
    const res = this.db.prepare("DELETE FROM outbox_consumers WHERE id = ?").run(id);
    return res.changes > 0;
  }

  // ---------- dispatcher primitives (all transitions guarded, idempotent) ----------

  /** Pending intents due for this consumer, seq-ordered, excluding in-flight consumers backlog. */
  dueIntents(consumerId: string, limit: number, nowMs: number): number[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM outbox_intents
         WHERE state = 'pending' AND consumer_id = ? AND next_retry_at <= ?
         ORDER BY event_seq ASC LIMIT ?`
      )
      .all(consumerId, nowMs, limit) as Array<{ id: number }>;
    return rows.map((r) => r.id);
  }

  /**
   * Atomic claim: only succeeds while the row is still pending, so a second
   * dispatcher (duplicate connection, another process) can never drain the
   * same intent concurrently. Returns the claimed snapshot or undefined.
   */
  claimIntent(intentId: number, claimToken: string, nowMs: number): OutboxIntent | undefined {
    const res = this.db
      .prepare(
        `UPDATE outbox_intents
         SET state = 'in_flight', claimed_at = ?, claim_token = ?
         WHERE id = ? AND state = 'pending'`
      )
      .run(nowMs, claimToken, intentId);
    if (res.changes !== 1) return undefined;
    return this.getIntent(intentId);
  }

  claimToken(): string {
    return randomBytes(12).toString("hex");
  }

  markDelivered(intentId: number, claimToken: string): boolean {
    const current = this.db
      .prepare("SELECT attempts, dead_cycles FROM outbox_intents WHERE id = ? AND state = 'in_flight' AND claim_token = ?")
      .get(intentId, claimToken) as { attempts: number; dead_cycles: number } | undefined;
    if (!current) return false;
    const res = this.db
      .prepare(
        `UPDATE outbox_intents
         SET state = 'delivered', delivered_at = ?, dead_reason = NULL, last_error = NULL,
             dead_at = NULL, claimed_at = NULL, claim_token = NULL
         WHERE id = ? AND state = 'in_flight' AND claim_token = ?`
      )
      .run(new Date().toISOString(), intentId, claimToken);
    if (res.changes === 1) {
      this.recordAttempt(intentId, current.dead_cycles, current.attempts + 1, "delivered", null);
    }
    return res.changes === 1;
  }

  /** Append one attempt-history row (#891). Internal bookkeeping only. */
  recordAttempt(intentId: number, cycle: number, attempt: number, outcome: string, error: string | null): void {
    this.db
      .prepare(
        "INSERT INTO outbox_attempt_history (intent_id, cycle, attempt, outcome, error, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(intentId, cycle, attempt, outcome, error, new Date().toISOString());
  }

  attemptHistory(intentId: number): Array<{
    cycle: number;
    attempt: number;
    outcome: string;
    error: string | null;
    created_at: string;
  }> {
    return this.db
      .prepare(
        `SELECT cycle, attempt, outcome, error, created_at FROM outbox_attempt_history
         WHERE intent_id = ? ORDER BY id ASC`
      )
      .all(intentId) as Array<{ cycle: number; attempt: number; outcome: string; error: string | null; created_at: string }>;
  }

  /** Operator-action audit trail for DLQ controls (#891). Detail is JSON, secret-free by construction. */
  recordDlqAudit(action: string, actor: string, detail: Record<string, unknown>): void {
    this.db
      .prepare("INSERT INTO outbox_dlq_audit (action, actor, detail, created_at) VALUES (?, ?, ?, ?)")
      .run(action, actor, JSON.stringify(detail), new Date().toISOString());
  }

  dlqAuditLog(limit = 100): Array<{ id: number; action: string; actor: string; detail: unknown; created_at: string }> {
    const rows = this.db
      .prepare("SELECT id, action, actor, detail, created_at FROM outbox_dlq_audit ORDER BY id DESC LIMIT ?")
      .all(Math.max(1, Math.min(1000, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      action: String(r.action),
      actor: String(r.actor),
      detail: JSON.parse(String(r.detail)) as unknown,
      created_at: String(r.created_at),
    }));
  }

  /** Delete dead intents (and their history) by id; live intents are never touched. */
  purgeDeadIntents(intentIds: readonly number[]): number[] {
    if (intentIds.length === 0) return [];
    return this.db.transaction((): number[] => {
      const purged: number[] = [];
      const del = this.db.prepare("DELETE FROM outbox_intents WHERE id = ? AND state = 'dead'");
      const delHistory = this.db.prepare("DELETE FROM outbox_attempt_history WHERE intent_id = ?");
      for (const id of intentIds) {
        if (del.run(id).changes === 1) {
          delHistory.run(id);
          purged.push(id);
        }
      }
      return purged;
    })();
  }

  /**
   * Failure transition for a claimed intent. Terminal attempts dead-letter it;
   * otherwise the intent returns to pending with caller-computed nextRetryAt.
   * A stale claim token (intent already reclaimed) makes this a no-op so a
   * resurrected dispatcher cannot corrupt another dispatcher's bookkeeping.
   */
  recordFailure(
    intentId: number,
    claimToken: string,
    error: string,
    maxAttempts: number,
    nextRetryAt: number
  ): "scheduled" | "dead" | "stale" {
    const current = this.db
      .prepare("SELECT attempts, dead_cycles FROM outbox_intents WHERE id = ? AND state = 'in_flight' AND claim_token = ?")
      .get(intentId, claimToken) as { attempts: number; dead_cycles: number } | undefined;
    if (!current) return "stale";
    const attempts = current.attempts + 1;
    if (attempts >= maxAttempts) {
      this.db
        .prepare(
          `UPDATE outbox_intents
           SET state = 'dead', attempts = ?, dead_reason = 'max_attempts', last_error = ?,
               dead_at = ?, dead_cycles = dead_cycles + 1,
               claimed_at = NULL, claim_token = NULL, delivered_at = NULL
           WHERE id = ?`
        )
        .run(attempts, error, new Date().toISOString(), intentId);
      this.recordAttempt(intentId, current.dead_cycles + 1, attempts, "dead", error);
      return "dead";
    }
    this.db
      .prepare(
        `UPDATE outbox_intents
         SET state = 'pending', attempts = ?, last_error = ?, next_retry_at = ?,
             claimed_at = NULL, claim_token = NULL
         WHERE id = ?`
      )
      .run(attempts, error, nextRetryAt, intentId);
    this.recordAttempt(intentId, current.dead_cycles, attempts, "retry", error);
    return "scheduled";
  }

  /**
   * Graceful-shutdown release: hand one claim this process still holds back to
   * `pending` without burning an attempt. Guarded by the claim token, so it can
   * never steal an intent another dispatcher process has claimed or finished.
   */
  releaseClaim(intentId: number, claimToken: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE outbox_intents
         SET state = 'pending', claimed_at = NULL, claim_token = NULL
         WHERE id = ? AND state = 'in_flight' AND claim_token = ?`
      )
      .run(intentId, claimToken);
    return res.changes === 1;
  }

  /** Crash recovery: return in_flight intents whose claim timed out to pending. */
  reclaimStale(claimTimeoutMs: number, nowMs: number): number {
    const res = this.db
      .prepare(
        `UPDATE outbox_intents
         SET state = 'pending', claimed_at = NULL, claim_token = NULL,
             last_error = COALESCE(last_error, 'claim_timeout_reclaim')
         WHERE state = 'in_flight' AND claimed_at IS NOT NULL AND claimed_at <= ?`
      )
      .run(nowMs - claimTimeoutMs);
    return res.changes;
  }

  /**
   * Manual dead-letter replay: reset to pending for immediate re-dispatch.
   * Guarded on `state = 'dead'`, so replaying an intent that is already
   * pending, in flight or delivered is a no-op (returns false).
   *
   * By default `attempts` is preserved (the HTTP replay endpoint's historical
   * behaviour). Pass `resetAttempts` to give the intent a fresh retry budget,
   * which the operator replay tool uses so one transient failure right after
   * recovery does not immediately dead-letter the intent again.
   */
  replayIntent(intentId: number, opts: { resetAttempts?: boolean } = {}): boolean {
    const current = this.db
      .prepare("SELECT attempts, dead_cycles FROM outbox_intents WHERE id = ? AND state = 'dead'")
      .get(intentId) as { attempts: number; dead_cycles: number } | undefined;
    if (!current) return false;
    const res = this.db
      .prepare(
        `UPDATE outbox_intents
         SET state = 'pending', next_retry_at = 0, dead_reason = NULL, last_error = NULL,
             dead_at = NULL, claimed_at = NULL, claim_token = NULL,
             attempts = CASE WHEN ? = 1 THEN 0 ELSE attempts END
         WHERE id = ? AND state = 'dead'`
      )
      .run(opts.resetAttempts ? 1 : 0, intentId);
    if (res.changes === 1) {
      this.recordAttempt(intentId, current.dead_cycles, current.attempts, "replayed", null);
    }
    return res.changes === 1;
  }

  // ---------- reorg safety ----------

  /**
   * Retract every journal event committed after `ledger` (exclusive). Pending
   * and in-flight intents are dead-lettered; delivered intents keep their
   * delivered state but their event rows carry a retraction tombstone that
   * replay consumers can reconcile against. Coordinated by the dual-read
   * reconciliation service via POST /api/outbox/retract.
   */
  retractAfterLedger(ledger: number, reason: string): RetractResult {
    return this.db.transaction((): RetractResult => {
      const now = new Date().toISOString();
      const events = this.db
        .prepare(
          "UPDATE outbox_events SET retracted_at = ?, retract_reason = ? WHERE ledger > ? AND retracted_at IS NULL"
        )
        .run(now, reason, ledger);
      const nowIso = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO outbox_attempt_history (intent_id, cycle, attempt, outcome, error, created_at)
           SELECT id, dead_cycles + 1, attempts, 'dead', 'reorg_retracted', ? FROM outbox_intents
           WHERE state IN ('pending', 'in_flight')
             AND event_seq IN (SELECT seq FROM outbox_events WHERE retracted_at IS NOT NULL)`
        )
        .run(nowIso);
      const intents = this.db
        .prepare(
          `UPDATE outbox_intents
           SET state = 'dead', dead_reason = 'reorg_retracted', dead_at = ?,
               dead_cycles = dead_cycles + 1, claimed_at = NULL, claim_token = NULL
           WHERE state IN ('pending', 'in_flight')
             AND event_seq IN (SELECT seq FROM outbox_events WHERE retracted_at IS NOT NULL)`
        )
        .run(nowIso);
      if (events.changes > 0) {
        const markDirty = this.db.prepare(
          "INSERT INTO analytics_counters(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        );
        markDirty.run(ANALYTICS_DIRTY_LEDGER_KEY, String(ledger));
        markDirty.run(ANALYTICS_DIRTY_REASON_KEY, reason);
      }
      return { events_retracted: events.changes, intents_retracted: intents.changes };
    })();
  }

  // ---------- replay / observability queries ----------

  /** Cursor-based replay feed: monotonic seq, oldest-first, retracted rows excluded. */
  replayEvents(streamId: string, afterSeq: number, limit: number): OutboxReplayPage {
    const rows = this.db
      .prepare(
        `SELECT o.seq, o.idempotency_key, o.event_id, o.stream_id, o.name, o.ledger,
                e.ledger_closed_at, e.tx_hash, o.ledger_cursor, o.payload, o.ingested_at
         FROM outbox_events o
         LEFT JOIN events e ON e.id = o.event_id
         WHERE o.stream_id = ? AND o.seq > ? AND o.retracted_at IS NULL
         ORDER BY o.seq ASC LIMIT ?`
      )
      .all(streamId, afterSeq, limit) as Array<Record<string, unknown>>;
    const events = rows.map((r) => ({
      seq: Number(r.seq),
      idempotency_key: String(r.idempotency_key),
      event_id: String(r.event_id),
      stream_id: r.stream_id === null || r.stream_id === undefined ? null : String(r.stream_id),
      name: String(r.name),
      ledger: Number(r.ledger),
      ledger_closed_at: String(r.ledger_closed_at),
      tx_hash: r.tx_hash === null || r.tx_hash === undefined ? null : String(r.tx_hash),
      ledger_cursor: String(r.ledger_cursor),
      payload: this.parsePayload(r.payload),
      ingested_at: String(r.ingested_at),
    }));
    return {
      events,
      next_cursor: events.length > 0 ? events[events.length - 1].seq : null,
    };
  }

  getEventBySeq(seq: number): OutboxEventRow | undefined {
    const row = this.db.prepare("SELECT * FROM outbox_events WHERE seq = ?").get(seq) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return {
      seq: Number(row.seq),
      idempotency_key: String(row.idempotency_key),
      event_id: String(row.event_id),
      stream_id: row.stream_id === null || row.stream_id === undefined ? null : String(row.stream_id),
      name: String(row.name),
      ledger: Number(row.ledger),
      ledger_cursor: String(row.ledger_cursor),
      payload: this.parsePayload(row.payload),
      ingested_at: String(row.ingested_at),
      retracted_at: (row.retracted_at as string) ?? null,
      retract_reason: (row.retract_reason as string) ?? null,
    };
  }

  /**
   * The whole journal, oldest first, retracted rows excluded — the feed a
   * materialized consumer folds from its own cursor. `ledger_closed_at` comes
   * from the event journal rather than `ingested_at`, because a projection that
   * buckets by chain time must not drift with indexer wall clock.
   */
  journalAfterSeq(afterSeq: number, limit: number): JournalRow[] {
    const rows = this.db
      .prepare(
        `SELECT o.seq, o.event_id, o.stream_id, o.name, o.ledger, o.ledger_cursor, o.payload,
                COALESCE(e.ledger_closed_at, o.ingested_at) AS ledger_closed_at
         FROM outbox_events o LEFT JOIN events e ON e.id = o.event_id
         WHERE o.seq > ? AND o.retracted_at IS NULL
         ORDER BY o.seq ASC LIMIT ?`
      )
      .all(afterSeq, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      seq: Number(row.seq),
      event_id: String(row.event_id),
      stream_id: row.stream_id === null || row.stream_id === undefined ? null : String(row.stream_id),
      name: String(row.name),
      ledger: Number(row.ledger),
      ledger_cursor: String(row.ledger_cursor),
      ledger_closed_at: String(row.ledger_closed_at),
      payload: this.parsePayload(row.payload),
    }));
  }

  /**
   * Retracted/reorg journal rows, oldest first. Retracted rows are excluded
   * from `journalAfterSeq`; this list lets an auditor-grade export state
   * explicitly what was excluded and why (issue #829).
   */
  retractedEvents(): Array<{
    seq: number;
    event_id: string;
    ledger: number;
    name: string;
    retracted_at: string;
    retract_reason: string | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT seq, event_id, ledger, name, retracted_at, retract_reason
         FROM outbox_events WHERE retracted_at IS NOT NULL ORDER BY seq ASC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      seq: Number(row.seq),
      event_id: String(row.event_id),
      ledger: Number(row.ledger),
      name: String(row.name),
      retracted_at: String(row.retracted_at),
      retract_reason: row.retract_reason === null || row.retract_reason === undefined ? null : String(row.retract_reason),
    }));
  }

  /**
   * Journal rows for one stream, or for every stream an address is party to
   * (sender or recipient), restricted to `names`, oldest first, retracted rows
   * excluded. Backs GraphQL subscription catch-up/resume (#894): the same
   * journal and `seq` cursor as `replayEvents`/`journalAfterSeq`, with the scope
   * and name filters pushed into SQL so a resume never scans unrelated events.
   */
  journalForScopeAfterSeq(query: {
    streamId?: string;
    address?: string;
    names: readonly string[];
    afterSeq: number;
    limit: number;
  }): JournalRow[] {
    if (query.names.length === 0) return [];
    const marks = query.names.map(() => "?").join(", ");
    const scopeSql =
      query.streamId !== undefined
        ? "o.stream_id = ?"
        : "o.stream_id IN (SELECT stream_id FROM streams WHERE sender = ? OR recipient = ?)";
    const scopeArgs = query.streamId !== undefined ? [query.streamId] : [query.address, query.address];
    const rows = this.db
      .prepare(
        `SELECT o.seq, o.event_id, o.stream_id, o.name, o.ledger, o.ledger_cursor, o.payload,
                COALESCE(e.ledger_closed_at, o.ingested_at) AS ledger_closed_at
         FROM outbox_events o LEFT JOIN events e ON e.id = o.event_id
         WHERE ${scopeSql} AND o.name IN (${marks}) AND o.seq > ? AND o.retracted_at IS NULL
         ORDER BY o.seq ASC LIMIT ?`
      )
      .all(...scopeArgs, ...query.names, query.afterSeq, query.limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      seq: Number(row.seq),
      event_id: String(row.event_id),
      stream_id: row.stream_id === null || row.stream_id === undefined ? null : String(row.stream_id),
      name: String(row.name),
      ledger: Number(row.ledger),
      ledger_cursor: String(row.ledger_cursor),
      ledger_closed_at: String(row.ledger_closed_at),
      payload: this.parsePayload(row.payload),
    }));
  }

  /**
   * The stream's deposit as the journal had it just before `seq`: the latest
   * `stream_created` / `stream_topped_up` row below it. Lets a subscription
   * decide deterministically whether a withdrawal settled the stream, both
   * live and on replay (the contract emits no "completed" event).
   */
  depositBeforeSeq(streamId: string, seq: number): string | null {
    const row = this.db
      .prepare(
        `SELECT name, payload FROM outbox_events
         WHERE stream_id = ? AND seq < ? AND retracted_at IS NULL
           AND name IN ('stream_created', 'stream_topped_up')
         ORDER BY seq DESC LIMIT 1`
      )
      .get(streamId, seq) as { name: string; payload: unknown } | undefined;
    if (!row) return null;
    const payload = this.parsePayload(row.payload);
    const value = row.name === "stream_created" ? payload.deposit : payload.new_deposit;
    return value === undefined || value === null ? null : String(value);
  }

  /** Highest journal row that has not been retracted. */
  journalTip(): { seq: number; ledger: number } {
    const row = this.db
      .prepare("SELECT MAX(seq) AS seq, MAX(ledger) AS ledger FROM outbox_events WHERE retracted_at IS NULL")
      .get() as { seq: number | null; ledger: number | null };
    return { seq: row.seq ?? 0, ledger: row.ledger ?? 0 };
  }

  getIntent(id: number): OutboxIntent | undefined {
    const row = this.db
      .prepare(
        `SELECT i.*, e.stream_id, e.name, e.ledger, e.payload
         FROM outbox_intents i JOIN outbox_events e ON e.seq = i.event_seq
         WHERE i.id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.toIntent(row) : undefined;
  }

  listIntents(filter: { state?: OutboxState; consumerId?: string; limit: number }): OutboxIntent[] {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter.state) {
      conditions.push("i.state = ?");
      params.push(filter.state);
    }
    if (filter.consumerId) {
      conditions.push("i.consumer_id = ?");
      params.push(filter.consumerId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    params.push(filter.limit);
    const rows = this.db
      .prepare(
        `SELECT i.*, e.stream_id, e.name, e.ledger, e.payload
         FROM outbox_intents i JOIN outbox_events e ON e.seq = i.event_seq
         ${where} ORDER BY i.id ASC LIMIT ?`
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.toIntent(r));
  }

  /**
   * DLQ inspector query (#891): dead intents matching every supplied filter,
   * oldest dead-letter first, with the exact matching total. Age is measured
   * from `dead_at` (falling back to `created_at` for pre-#891 rows).
   */
  listDeadIntents(filter: {
    consumerId?: string;
    reason?: string;
    minAgeMs?: number;
    maxAgeMs?: number;
    minAttempts?: number;
    maxAttempts?: number;
    eventIds?: string[];
    intentIds?: number[];
    limit: number;
    offset?: number;
    nowMs?: number;
  }): { intents: OutboxIntent[]; total: number } {
    const nowMs = filter.nowMs ?? Date.now();
    const conditions = ["i.state = 'dead'"];
    const params: unknown[] = [];
    if (filter.consumerId) {
      conditions.push("i.consumer_id = ?");
      params.push(filter.consumerId);
    }
    if (filter.reason) {
      conditions.push("i.dead_reason = ?");
      params.push(filter.reason);
    }
    if (filter.minAgeMs !== undefined) {
      conditions.push("COALESCE(i.dead_at, i.created_at) <= ?");
      params.push(new Date(nowMs - filter.minAgeMs).toISOString());
    }
    if (filter.maxAgeMs !== undefined) {
      conditions.push("COALESCE(i.dead_at, i.created_at) >= ?");
      params.push(new Date(nowMs - filter.maxAgeMs).toISOString());
    }
    if (filter.minAttempts !== undefined) {
      conditions.push("i.attempts >= ?");
      params.push(filter.minAttempts);
    }
    if (filter.maxAttempts !== undefined) {
      conditions.push("i.attempts <= ?");
      params.push(filter.maxAttempts);
    }
    if (filter.eventIds && filter.eventIds.length > 0) {
      conditions.push(`i.event_id IN (${filter.eventIds.map(() => "?").join(", ")})`);
      params.push(...filter.eventIds);
    }
    if (filter.intentIds && filter.intentIds.length > 0) {
      conditions.push(`i.id IN (${filter.intentIds.map(() => "?").join(", ")})`);
      params.push(...filter.intentIds);
    }
    const where = `WHERE ${conditions.join(" AND ")}`;
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM outbox_intents i ${where}`).get(...params) as { n: number }
    ).n;
    const rows = this.db
      .prepare(
        `SELECT i.*, e.stream_id, e.name, e.ledger, e.payload
         FROM outbox_intents i JOIN outbox_events e ON e.seq = i.event_seq
         ${where} ORDER BY COALESCE(i.dead_at, i.created_at) ASC, i.id ASC LIMIT ? OFFSET ?`
      )
      .all(...params, filter.limit, filter.offset ?? 0) as Array<Record<string, unknown>>;
    return { intents: rows.map((r) => this.toIntent(r)), total };
  }

  /** Whole-DLQ aggregates for the inspector header/metrics (#891). */
  dlqSummary(nowMs: number = Date.now()): {
    depth: number;
    countsByReason: Record<string, number>;
    oldestAgeMs: number;
  } {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(dead_reason, 'unknown') AS reason, COUNT(*) AS n,
                MIN(COALESCE(dead_at, created_at)) AS oldest
         FROM outbox_intents WHERE state = 'dead' GROUP BY reason`
      )
      .all() as Array<{ reason: string; n: number; oldest: string | null }>;
    const countsByReason: Record<string, number> = {};
    let depth = 0;
    let oldestAgeMs = 0;
    for (const row of rows) {
      countsByReason[row.reason] = row.n;
      depth += row.n;
      if (row.oldest !== null) {
        oldestAgeMs = Math.max(oldestAgeMs, Math.max(0, nowMs - Date.parse(row.oldest)));
      }
    }
    return { depth, countsByReason, oldestAgeMs };
  }

  stats(): OutboxStats {
    const depth = { pending: 0, in_flight: 0, delivered: 0, dead: 0 } as Record<OutboxState, number>;
    const rows = this.db
      .prepare("SELECT state, COUNT(*) AS n FROM outbox_intents GROUP BY state")
      .all() as Array<{ state: string; n: number }>;
    for (const r of rows) {
      if (OUTBOX_STATES.includes(r.state as OutboxState)) depth[r.state as OutboxState] = r.n;
    }
    const oldest = this.db
      .prepare("SELECT MIN(created_at) AS t FROM outbox_intents WHERE state = 'pending'")
      .get() as { t: string | null };
    const oldestDead = this.db
      .prepare("SELECT MIN(COALESCE(dead_at, created_at)) AS t FROM outbox_intents WHERE state = 'dead'")
      .get() as { t: string | null };
    const maxSeq = this.db.prepare("SELECT MAX(seq) AS m FROM outbox_events").get() as { m: number | null };
    const eventCount = this.db.prepare("SELECT COUNT(*) AS n FROM outbox_events").get() as { n: number };
    return {
      events: eventCount.n,
      depth,
      oldestPendingAgeMs: oldest.t === null ? 0 : Math.max(0, Date.now() - Date.parse(oldest.t)),
      oldestDeadAgeMs: oldestDead.t === null ? 0 : Math.max(0, Date.now() - Date.parse(oldestDead.t)),
      maxSeq: maxSeq.m ?? 0,
    };
  }

  private parsePayload(raw: unknown): Record<string, unknown> {
    try {
      return JSON.parse(String(raw)) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  private toConsumer(row: Record<string, unknown>): OutboxConsumer {
    return {
      id: String(row.id),
      kind: row.kind as OutboxConsumerKind,
      url: (row.url as string) ?? null,
      secret: (row.secret as string) ?? null,
      max_attempts: Number(row.max_attempts),
      rate_limit_per_sec: row.rate_limit_per_sec === null ? null : Number(row.rate_limit_per_sec),
      status: row.status as "active" | "disabled",
      created_at: String(row.created_at),
    };
  }

  private toIntent(row: Record<string, unknown>): OutboxIntent {
    return {
      id: Number(row.id),
      event_seq: Number(row.event_seq),
      consumer_id: String(row.consumer_id),
      idempotency_key: String(row.idempotency_key),
      state: row.state as OutboxState,
      attempts: Number(row.attempts),
      next_retry_at: Number(row.next_retry_at),
      claimed_at: row.claimed_at === null ? null : Number(row.claimed_at),
      claim_token: (row.claim_token as string) ?? null,
      delivered_at: (row.delivered_at as string) ?? null,
      dead_reason: (row.dead_reason as string) ?? null,
      last_error: (row.last_error as string) ?? null,
      dead_at: (row.dead_at as string) ?? null,
      dead_cycles: Number(row.dead_cycles ?? 0),
      created_at: String(row.created_at),
      event_id: String(row.event_id),
      stream_id: row.stream_id === null || row.stream_id === undefined ? null : String(row.stream_id),
      name: String(row.name),
      ledger: Number(row.ledger),
      payload: this.parsePayload(row.payload),
    };
  }
}

export function newOutboxEventFromDecoded(event: DecodedEvent, fallbackCursor: string): NewOutboxEvent {
  return {
    id: event.id,
    name: event.name,
    streamId: event.streamId,
    ledger: event.ledger,
    ledgerCursor: event.pagingToken || fallbackCursor,
    payload: event.data,
  };
}
