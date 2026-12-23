/**
 * Durable per-stream facts folded from the outbox journal.
 *
 * Payroll analytics (#824) and stream health scoring (#825) both need the same
 * deterministic stream history: deposits, claims, refunds, a piecewise release
 * schedule, pause intervals and rate changes. Folding that twice would let the
 * two views disagree, so this module is the single fold. It is a projection of
 * the same immutable journal the materialized analytics views consume, with
 * its own cursor. Replaying the journal from zero produces identical rows.
 *
 * Amounts are kept as decimal strings in SQLite and BigInt in process: no
 * atomic-unit value ever passes through a floating-point number.
 */
import type Database from "better-sqlite3";
import type { JournalSource } from "../analytics/types.js";

export type FactStatus = "active" | "paused" | "cancelled" | "depleted";

export interface FactSegment {
  start_ms: number;
  end_ms: number;
  allocation: bigint;
  basis_seconds: bigint;
}

export interface FactPause {
  paused_at_ms: number;
  resumed_at_ms: number | null;
  shift_ms: number;
}

export interface StreamFactState {
  stream_id: string;
  sender: string;
  recipient: string;
  token: string;
  deposit: bigint;
  claimed: bigint;
  settled: bigint;
  refunded: bigint;
  start_ms: number;
  end_ms: number;
  rate_per_second: bigint;
  status: FactStatus;
  paused_at_ms: number | null;
  visible_from_ms: number;
  segments: FactSegment[];
  pauses: FactPause[];
  refund_target: string | null;
  created_ms: number;
  created_seq: number;
  terminal_ms: number | null;
  last_event_ms: number;
  updated_seq: number;
}

export interface StreamFactEventRow {
  seq: number;
  stream_id: string;
  name: string;
  at_ms: number;
  ledger: number;
  amount: string;
  extra: Record<string, string | number | null>;
}

export interface FactWatermark {
  last_seq: number;
  last_ledger: number;
  last_event_ms: number;
  streams: number;
  events: number;
  retractions_seen: number;
}

interface RawJournalEvent {
  seq: number;
  name: string;
  stream_id: string | null;
  ledger: number;
  ledger_closed_at: string;
  payload: Record<string, unknown>;
}

const FACT_EVENTS = new Set([
  "stream_created",
  "stream_topped_up",
  "withdrawn",
  "stream_cancelled",
  "stream_paused",
  "stream_resumed",
  "rate_change_accepted",
  "ownership_accepted",
  "sender_transferred",
  "stream_refund_target_changed",
]);

function num(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function text(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (typeof value === "number") return String(value);
  return null;
}

export function factEventMs(event: { ledger_closed_at: string }): number {
  const parsed = Date.parse(event.ledger_closed_at);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function factRateOf(deposit: bigint, startMs: number, endMs: number): bigint {
  const span = BigInt(Math.max(0, endMs - startMs)) / 1000n;
  if (span <= 0n) return deposit;
  return deposit / span;
}

/** The schedule a stream accrues against; empty segments means the single window. */
export function factScheduleSegments(state: StreamFactState): FactSegment[] {
  if (state.segments.length > 0) return state.segments;
  return [
    {
      start_ms: state.start_ms,
      end_ms: state.end_ms,
      allocation: state.deposit,
      basis_seconds: BigInt(Math.max(0, state.end_ms - state.start_ms)) / 1000n,
    },
  ];
}

/** Floor-division accrual at a wall-clock instant, matching the contract formula. */
export function factAccruedAt(state: StreamFactState, atMs: number): bigint {
  const at = BigInt(Math.max(0, Math.floor(atMs / 1000)));
  let total = 0n;
  for (const segment of factScheduleSegments(state)) {
    const start = BigInt(Math.max(0, Math.floor(segment.start_ms / 1000)));
    const end = BigInt(Math.max(0, Math.floor(segment.end_ms / 1000)));
    const elapsed = at <= start ? 0n : at >= end ? end - start : at - start;
    const amount =
      segment.basis_seconds > 0n
        ? (segment.allocation * elapsed) / segment.basis_seconds
        : elapsed > 0n
          ? segment.allocation
          : 0n;
    total += amount < segment.allocation ? amount : segment.allocation;
  }
  return total;
}

/**
 * Accrual that actually took effect: a paused stream freezes at its pause
 * instant, a cancelled stream stops at the cancellation split, and a depleted
 * stream cannot accrue past its deposit. This is what makes forecasts and
 * health scores piecewise instead of phantom-accruing after an interruption.
 */
export function factEffectiveAccruedAt(state: StreamFactState, atMs: number): bigint {
  let capMs = atMs;
  if (state.status === "paused" && state.paused_at_ms !== null) {
    capMs = Math.min(capMs, state.paused_at_ms);
  }
  if ((state.status === "cancelled" || state.status === "depleted") && state.terminal_ms !== null) {
    capMs = Math.min(capMs, state.terminal_ms);
  }
  const raw = factAccruedAt(state, capMs);
  if (state.status === "cancelled") {
    // sender_amount returned on cancellation; earned = deposit - refunded.
    const earnedCap = state.deposit - state.refunded;
    return raw > earnedCap ? (earnedCap > 0n ? earnedCap : 0n) : raw;
  }
  if (state.status === "depleted") return raw > state.deposit ? state.deposit : raw;
  return raw;
}

/** Accrual released inside [fromMs, toMs], bounded by the stream's lifecycle. */
export function factAccrualInRange(state: StreamFactState, fromMs: number, toMs: number): bigint {
  if (toMs <= fromMs) return 0n;
  if (state.created_ms > toMs) return 0n;
  const endAccrued = factEffectiveAccruedAt(state, toMs);
  const startAccrued = factEffectiveAccruedAt(state, fromMs);
  return endAccrued > startAccrued ? endAccrued - startAccrued : 0n;
}

/** Escrow still held by the contract for this stream. */
export function factRemainingEscrow(state: StreamFactState): bigint {
  const remaining = state.deposit - state.claimed - state.settled - state.refunded;
  return remaining > 0n ? remaining : 0n;
}

/** Latest unclaimed accrued balance the recipient can withdraw now. */
export function factUnclaimed(state: StreamFactState, atMs: number): bigint {
  const accrued = factEffectiveAccruedAt(state, atMs);
  const paid = state.claimed + (state.status === "cancelled" ? state.settled : 0n);
  const unclaimed = accrued - paid;
  return unclaimed > 0n ? unclaimed : 0n;
}

/** Accrual the stream still expects to release after `atMs` through its end. */
export function factUpcomingLiability(state: StreamFactState, atMs: number): bigint {
  if (state.status === "cancelled" || state.status === "depleted") return 0n;
  const now = factEffectiveAccruedAt(state, atMs);
  const end = factEffectiveAccruedAt(state, state.end_ms);
  const remaining = end - now;
  if (remaining <= 0n) return 0n;
  const escrow = factRemainingEscrow(state);
  return remaining < escrow ? remaining : escrow;
}

function parseSegments(raw: unknown): FactSegment[] {
  if (typeof raw !== "string" || raw === "") return [];
  try {
    const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((segment) => ({
      start_ms: Number(segment.start_ms),
      end_ms: Number(segment.end_ms),
      allocation: BigInt(String(segment.allocation ?? "0")),
      basis_seconds: BigInt(String(segment.basis_seconds ?? "0")),
    }));
  } catch {
    return [];
  }
}

function serializeSegments(segments: FactSegment[]): string {
  return JSON.stringify(
    segments.map((segment) => ({
      start_ms: segment.start_ms,
      end_ms: segment.end_ms,
      allocation: segment.allocation.toString(),
      basis_seconds: segment.basis_seconds.toString(),
    })),
  );
}

function serializeValue(value: string | number | null): string | number | null {
  return value;
}

export interface FactListFilter {
  sender?: string;
  recipient?: string;
  token?: string;
  statuses?: readonly FactStatus[];
  limit?: number;
  offset?: number;
}

export class StreamFactStore {
  private readonly stmtUpsert;
  private readonly stmtGet;
  private readonly stmtInsertEvent;
  private readonly stmtMetaSet;
  private readonly stmtMetaGet;
  private readonly stmtCountStreams;
  private readonly stmtCountEvents;

  constructor(
    private readonly db: Database.Database,
    private readonly journal: JournalSource,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS stream_fact_streams (
        stream_id TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        token TEXT NOT NULL,
        deposit TEXT NOT NULL,
        claimed TEXT NOT NULL DEFAULT '0',
        settled TEXT NOT NULL DEFAULT '0',
        refunded TEXT NOT NULL DEFAULT '0',
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        rate_per_second TEXT NOT NULL,
        status TEXT NOT NULL,
        paused_at_ms INTEGER,
        visible_from_ms INTEGER NOT NULL DEFAULT 0,
        segments_json TEXT NOT NULL DEFAULT '[]',
        pauses_json TEXT NOT NULL DEFAULT '[]',
        refund_target TEXT,
        created_ms INTEGER NOT NULL,
        created_seq INTEGER NOT NULL,
        terminal_ms INTEGER,
        last_event_ms INTEGER NOT NULL,
        updated_seq INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fact_streams_sender ON stream_fact_streams(sender, status, stream_id);
      CREATE INDEX IF NOT EXISTS idx_fact_streams_recipient ON stream_fact_streams(recipient, stream_id);
      CREATE TABLE IF NOT EXISTS stream_fact_events (
        seq INTEGER PRIMARY KEY,
        stream_id TEXT NOT NULL,
        name TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        ledger INTEGER NOT NULL,
        amount TEXT NOT NULL DEFAULT '0',
        extra_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_fact_events_stream_time ON stream_fact_events(stream_id, at_ms, seq);
      CREATE TABLE IF NOT EXISTS stream_fact_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.stmtUpsert = this.db.prepare(
      `INSERT INTO stream_fact_streams
       (stream_id, sender, recipient, token, deposit, claimed, settled, refunded, start_ms, end_ms,
        rate_per_second, status, paused_at_ms, visible_from_ms, segments_json, pauses_json,
        refund_target, created_ms, created_seq, terminal_ms, last_event_ms, updated_seq)
       VALUES (@stream_id, @sender, @recipient, @token, @deposit, @claimed, @settled, @refunded,
               @start_ms, @end_ms, @rate_per_second, @status, @paused_at_ms, @visible_from_ms,
               @segments_json, @pauses_json, @refund_target, @created_ms, @created_seq, @terminal_ms,
               @last_event_ms, @updated_seq)
       ON CONFLICT(stream_id) DO UPDATE SET
         sender=excluded.sender, recipient=excluded.recipient, token=excluded.token,
         deposit=excluded.deposit, claimed=excluded.claimed, settled=excluded.settled,
         refunded=excluded.refunded, start_ms=excluded.start_ms, end_ms=excluded.end_ms,
         rate_per_second=excluded.rate_per_second, status=excluded.status,
         paused_at_ms=excluded.paused_at_ms, visible_from_ms=excluded.visible_from_ms,
         segments_json=excluded.segments_json, pauses_json=excluded.pauses_json,
         refund_target=excluded.refund_target, created_ms=excluded.created_ms,
         created_seq=excluded.created_seq, terminal_ms=excluded.terminal_ms,
         last_event_ms=excluded.last_event_ms, updated_seq=excluded.updated_seq`,
    );
    this.stmtGet = this.db.prepare("SELECT * FROM stream_fact_streams WHERE stream_id = ?");
    this.stmtInsertEvent = this.db.prepare(
      `INSERT OR IGNORE INTO stream_fact_events (seq, stream_id, name, at_ms, ledger, amount, extra_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtMetaSet = this.db.prepare(
      "INSERT INTO stream_fact_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    this.stmtMetaGet = this.db.prepare("SELECT value FROM stream_fact_meta WHERE key = ?");
    this.stmtCountStreams = this.db.prepare("SELECT COUNT(*) AS n FROM stream_fact_streams");
    this.stmtCountEvents = this.db.prepare("SELECT COUNT(*) AS n FROM stream_fact_events");
  }

  private meta(key: string): string | undefined {
    const row = this.stmtMetaGet.get(key) as { value: string } | undefined;
    return row?.value;
  }

  private setMeta(key: string, value: string | number): void {
    this.stmtMetaSet.run(key, String(value));
  }

  private hydrate(row: Record<string, unknown>): StreamFactState {
    let pauses: FactPause[] = [];
    try {
      const parsed = JSON.parse(String(row.pauses_json ?? "[]")) as FactPause[];
      if (Array.isArray(parsed)) pauses = parsed;
    } catch {
      pauses = [];
    }
    return {
      stream_id: String(row.stream_id),
      sender: String(row.sender),
      recipient: String(row.recipient),
      token: String(row.token),
      deposit: BigInt(String(row.deposit ?? "0")),
      claimed: BigInt(String(row.claimed ?? "0")),
      settled: BigInt(String(row.settled ?? "0")),
      refunded: BigInt(String(row.refunded ?? "0")),
      start_ms: Number(row.start_ms),
      end_ms: Number(row.end_ms),
      rate_per_second: BigInt(String(row.rate_per_second ?? "0")),
      status: String(row.status) as FactStatus,
      paused_at_ms: row.paused_at_ms === null || row.paused_at_ms === undefined ? null : Number(row.paused_at_ms),
      visible_from_ms: Number(row.visible_from_ms ?? 0),
      segments: parseSegments(row.segments_json),
      pauses,
      refund_target: row.refund_target === null || row.refund_target === undefined ? null : String(row.refund_target),
      created_ms: Number(row.created_ms),
      created_seq: Number(row.created_seq),
      terminal_ms: row.terminal_ms === null || row.terminal_ms === undefined ? null : Number(row.terminal_ms),
      last_event_ms: Number(row.last_event_ms),
      updated_seq: Number(row.updated_seq),
    };
  }

  getState(streamId: string): StreamFactState | undefined {
    const row = this.stmtGet.get(streamId) as Record<string, unknown> | undefined;
    return row ? this.hydrate(row) : undefined;
  }

  listStates(filter: FactListFilter = {}): StreamFactState[] {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.sender) {
      clauses.push("sender = @sender");
      params.sender = filter.sender;
    }
    if (filter.recipient) {
      clauses.push("recipient = @recipient");
      params.recipient = filter.recipient;
    }
    if (filter.token) {
      clauses.push("token = @token");
      params.token = filter.token;
    }
    if (filter.statuses && filter.statuses.length > 0) {
      const names = filter.statuses.map((_, index) => `@status${index}`);
      clauses.push(`status IN (${names.join(", ")})`);
      filter.statuses.forEach((status, index) => {
        params[`status${index}`] = status;
      });
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(10_000, Math.floor(filter.limit ?? 10_000)));
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    params.limit = limit;
    params.offset = offset;
    const rows = this.db
      .prepare(`SELECT * FROM stream_fact_streams ${where} ORDER BY stream_id ASC LIMIT @limit OFFSET @offset`)
      .all(params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.hydrate(row));
  }

  listEvents(streamId: string, fromMs?: number, toMs?: number): StreamFactEventRow[] {
    const clauses = ["stream_id = ?"];
    const params: unknown[] = [streamId];
    if (fromMs !== undefined) {
      clauses.push("at_ms >= ?");
      params.push(fromMs);
    }
    if (toMs !== undefined) {
      clauses.push("at_ms <= ?");
      params.push(toMs);
    }
    const rows = this.db
      .prepare(`SELECT * FROM stream_fact_events WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      seq: Number(row.seq),
      stream_id: String(row.stream_id),
      name: String(row.name),
      at_ms: Number(row.at_ms),
      ledger: Number(row.ledger),
      amount: String(row.amount ?? "0"),
      extra: this.parseExtra(row.extra_json),
    }));
  }

  private parseExtra(raw: unknown): Record<string, string | number | null> {
    if (typeof raw !== "string" || raw === "") return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(parsed).map(([key, value]) => [
          key,
          typeof value === "number" || value === null ? value : String(value),
        ]),
      );
    } catch {
      return {};
    }
  }

  watermark(): FactWatermark {
    const streams = this.stmtCountStreams.get() as { n: number };
    const events = this.stmtCountEvents.get() as { n: number };
    return {
      last_seq: Number(this.meta("last_seq") ?? 0),
      last_ledger: Number(this.meta("last_ledger") ?? 0),
      last_event_ms: Number(this.meta("last_event_ms") ?? 0),
      streams: streams.n,
      events: events.n,
      retractions_seen: Number(this.meta("retractions_seen") ?? 0),
    };
  }

  isRebuildRequired(): boolean {
    const retracted = this.journal.retractedEvents?.().length ?? 0;
    return retracted !== Number(this.meta("retractions_seen") ?? 0);
  }

  /** Replay the whole journal into a clean projection. Deterministic by construction. */
  rebuild(): { applied: number; last_seq: number } {
    this.db.transaction(() => {
      this.db.exec("DELETE FROM stream_fact_streams; DELETE FROM stream_fact_events; DELETE FROM stream_fact_meta;");
    })();
    return this.refresh(Number.MAX_SAFE_INTEGER);
  }

  /**
   * Fold journal rows after the cursor. A retraction (reorg) invalidates every
   * earlier fold, so it triggers a clean rebuild instead of patching forward.
   */
  refresh(maxEvents = 10_000): { applied: number; last_seq: number } {
    if (this.isRebuildRequired() && Number(this.meta("last_seq") ?? 0) > 0) {
      return this.rebuild();
    }
    let cursor = Number(this.meta("last_seq") ?? 0);
    let applied = 0;
    let lastLedger = Number(this.meta("last_ledger") ?? 0);
    let lastEventMs = Number(this.meta("last_event_ms") ?? 0);
    const batchSize = 500;
    const cache = new Map<string, StreamFactState | null>();
    const dirty = new Map<string, StreamFactState>();
    const pendingEvents: Array<{ event: StreamFactEventRow }> = [];
    const retracted = this.journal.retractedEvents?.().length ?? 0;

    const get = (streamId: string): StreamFactState | undefined => {
      const cached = cache.get(streamId);
      if (cached !== undefined) return cached ?? undefined;
      const state = this.getState(streamId);
      cache.set(streamId, state ?? null);
      return state;
    };

    while (applied < maxEvents) {
      const limit = Math.min(batchSize, maxEvents - applied);
      const rows = this.journal.journalAfterSeq(cursor, limit) as unknown as RawJournalEvent[];
      if (rows.length === 0) break;
      for (const event of rows) {
        cursor = Math.max(cursor, event.seq);
        applied += 1;
        lastLedger = Math.max(lastLedger, event.ledger);
        const at = factEventMs(event);
        lastEventMs = Math.max(lastEventMs, at);
        if (!FACT_EVENTS.has(event.name)) continue;
        const outcome = this.applyEvent(event, at, get);
        if (outcome.state && outcome.streamId) {
          cache.set(outcome.streamId, outcome.state);
          dirty.set(outcome.streamId, outcome.state);
        }
        if (outcome.event) pendingEvents.push({ event: outcome.event });
      }
      if (rows.length < limit) break;
    }

    if (applied > 0) {
      this.db.transaction(() => {
        for (const state of dirty.values()) this.writeState(state);
        for (const { event } of pendingEvents) {
          this.stmtInsertEvent.run(
            event.seq,
            event.stream_id,
            event.name,
            event.at_ms,
            event.ledger,
            event.amount,
            JSON.stringify(event.extra),
          );
        }
        this.setMeta("last_seq", cursor);
        this.setMeta("last_ledger", lastLedger);
        this.setMeta("last_event_ms", lastEventMs);
        this.setMeta("retractions_seen", retracted);
      })();
    } else if (retracted !== Number(this.meta("retractions_seen") ?? 0)) {
      this.setMeta("retractions_seen", retracted);
    }
    return { applied, last_seq: cursor };
  }

  private writeState(state: StreamFactState): void {
    this.stmtUpsert.run({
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
      segments_json: serializeSegments(state.segments),
      pauses_json: JSON.stringify(state.pauses),
      refund_target: state.refund_target,
      created_ms: state.created_ms,
      created_seq: state.created_seq,
      terminal_ms: state.terminal_ms,
      last_event_ms: state.last_event_ms,
      updated_seq: state.updated_seq,
    });
  }

  private applyEvent(
    event: RawJournalEvent,
    atMs: number,
    get: (streamId: string) => StreamFactState | undefined,
  ): { state?: StreamFactState; streamId?: string; event?: StreamFactEventRow } {
    const payload = event.payload;
    const payloadStreamId = text(payload["stream_id"]);
    const streamId = event.stream_id ?? payloadStreamId;
    if (!streamId) return {};
    let state = get(streamId);
    if (event.name === "stream_created") {
      const sender = text(payload["sender"]);
      const recipient = text(payload["recipient"]);
      const token = text(payload["token"]);
      const deposit = num(payload["deposit"]);
      const start = num(payload["start_time"]);
      const end = num(payload["end_time"]);
      if (!sender || !recipient || !token || deposit === null || start === null || end === null) return {};
      if (state) return {};
      const startMs = Number(start) * 1000;
      const endMs = Number(end) * 1000;
      state = {
        stream_id: streamId,
        sender,
        recipient,
        token,
        deposit,
        claimed: 0n,
        settled: 0n,
        refunded: 0n,
        start_ms: startMs,
        end_ms: endMs,
        rate_per_second: factRateOf(deposit, startMs, endMs),
        status: "active",
        paused_at_ms: null,
        visible_from_ms: startMs,
        segments: [],
        pauses: [],
        refund_target: null,
        created_ms: atMs,
        created_seq: event.seq,
        terminal_ms: null,
        last_event_ms: atMs,
        updated_seq: event.seq,
      };
      return {
        state,
        streamId,
        event: {
          seq: event.seq,
          stream_id: streamId,
          name: event.name,
          at_ms: atMs,
          ledger: event.ledger,
          amount: deposit.toString(),
          extra: {},
        },
      };
    }
    if (!state) return {};
    state.last_event_ms = atMs;
    state.updated_seq = event.seq;
    const eventAt = (amount: bigint | string, extra: Record<string, string | number | null> = {}) => ({
      seq: event.seq,
      stream_id: streamId,
      name: event.name,
      at_ms: atMs,
      ledger: event.ledger,
      amount: typeof amount === "bigint" ? amount.toString() : amount,
      extra,
    });

    switch (event.name) {
      case "stream_topped_up": {
        const amount = num(payload["amount"]);
        if (amount === null) return {};
        if (state.segments.length === 0) {
          state.deposit += amount;
          state.rate_per_second = factRateOf(state.deposit, state.start_ms, state.end_ms);
        } else {
          const tail = state.segments[state.segments.length - 1]!;
          tail.allocation += amount;
          state.deposit += amount;
          state.rate_per_second =
            tail.basis_seconds > 0n ? tail.allocation / tail.basis_seconds : tail.allocation;
        }
        return {
          state,
          streamId,
          event: eventAt(amount, { new_deposit: state.deposit.toString() }),
        };
      }
      case "withdrawn": {
        const amount = num(payload["amount"]) ?? 0n;
        const withdrawnTotal = num(payload["withdrawn_total"]) ?? state.claimed + amount;
        const who = text(payload["recipient"]) ?? state.recipient;
        state.claimed = withdrawnTotal;
        if (state.claimed >= state.deposit && state.status !== "cancelled" && state.status !== "depleted") {
          state.status = "depleted";
          state.terminal_ms = atMs;
        }
        return { state, streamId, event: eventAt(amount, { recipient: who, withdrawn_total: state.claimed.toString() }) };
      }
      case "stream_cancelled": {
        const senderAmount = num(payload["sender_amount"]);
        const recipientAmount = num(payload["recipient_amount"]);
        if (senderAmount === null || recipientAmount === null) return {};
        state.settled += recipientAmount;
        state.refunded += senderAmount;
        state.status = "cancelled";
        state.terminal_ms = atMs;
        return {
          state,
          streamId,
          event: eventAt(recipientAmount, {
            sender_amount: senderAmount.toString(),
            recipient_amount: recipientAmount.toString(),
          }),
        };
      }
      case "stream_paused": {
        const pausedAt = num(payload["paused_at"]);
        if (state.status !== "active" || pausedAt === null) return {};
        const pausedMs = Number(pausedAt) * 1000;
        state.status = "paused";
        state.paused_at_ms = pausedMs;
        state.pauses.push({ paused_at_ms: pausedMs, resumed_at_ms: null, shift_ms: 0 });
        return { state, streamId, event: eventAt(0n, { paused_at_ms: pausedMs }) };
      }
      case "stream_resumed": {
        const newEnd = num(payload["new_end_time"]);
        if (state.status !== "paused" || newEnd === null) return {};
        const pausedMs = state.paused_at_ms ?? state.start_ms;
        const oldStart = state.start_ms;
        const oldEnd = state.end_ms;
        const newEndMs = Number(newEnd) * 1000;
        const shift = newEndMs - oldEnd;
        for (const segment of state.segments) {
          segment.start_ms += shift;
          segment.end_ms += shift;
        }
        state.start_ms += shift;
        state.end_ms = newEndMs;
        state.visible_from_ms =
          shift > 0 ? (pausedMs < oldStart ? oldStart + shift : pausedMs + shift) : pausedMs;
        state.status = "active";
        state.paused_at_ms = null;
        const open = state.pauses[state.pauses.length - 1];
        if (open && open.resumed_at_ms === null) {
          open.resumed_at_ms = atMs;
          open.shift_ms = shift;
        }
        return { state, streamId, event: eventAt(0n, { new_end_time: state.end_ms, shift_ms: shift }) };
      }
      case "rate_change_accepted": {
        const newRate = num(payload["new_amount_per_second"]);
        const deposit = num(payload["deposit"]);
        const adjustment = num(payload["adjustment"]);
        const effectiveFrom = num(payload["effective_from"]);
        const reserved = num(payload["reserved_at_new_rate"]);
        if (newRate === null || deposit === null || adjustment === null || effectiveFrom === null || reserved === null) {
          return {};
        }
        const from = Number(effectiveFrom) * 1000;
        const kept: FactSegment[] = [];
        for (const segment of factScheduleSegments(state)) {
          const endMs = Math.min(segment.end_ms, from);
          if (endMs > segment.start_ms) kept.push({ ...segment, end_ms: endMs });
        }
        kept.push({
          start_ms: from,
          end_ms: state.end_ms,
          allocation: reserved,
          basis_seconds: BigInt(Math.max(0, state.end_ms - from)) / 1000n,
        });
        state.deposit = deposit;
        state.rate_per_second = newRate;
        state.segments = kept;
        return {
          state,
          streamId,
          event: eventAt(adjustment, {
            new_amount_per_second: newRate.toString(),
            deposit: deposit.toString(),
            effective_from: Number(effectiveFrom),
            reserved_at_new_rate: reserved.toString(),
          }),
        };
      }
      case "ownership_accepted": {
        const role = Array.isArray(payload["role"]) ? payload["role"][0] : payload["role"];
        const previous = text(payload["previous_owner"]);
        const next = text(payload["new_owner"]);
        if (!previous || !next || typeof role !== "string") return {};
        const normalized = role.toLowerCase();
        if (normalized === "sender") state.sender = next;
        else if (normalized === "recipient") state.recipient = next;
        else return {};
        return { state, streamId };
      }
      case "sender_transferred": {
        const to = text(payload["sender_to"]);
        if (!to) return {};
        if (payload["refund_rights_transferred"] === true) state.refund_target = to;
        state.sender = to;
        return { state, streamId };
      }
      case "stream_refund_target_changed": {
        const target = text(payload["new_target"]);
        if (!target) return {};
        state.refund_target = target;
        return { state, streamId };
      }
      default:
        return {};
    }
  }
}
