import { redactSecretText } from "../redaction.js";
import type { OutboxDispatcher } from "./dispatcher.js";
import type { OutboxStore } from "./store.js";
import type { OutboxIntent } from "./types.js";

export interface DeadLetterFilter {
  /** Only dead intents for this consumer. */
  consumerId?: string;
  /** Only dead intents whose event id is in this list. */
  eventIds?: string[];
  /** Only dead intents with these ids. */
  intentIds?: number[];
  /** Only dead intents with this dead_reason (e.g. `max_attempts`). */
  reason?: string;
  /** Only entries dead-lettered at least this long ago (#891). */
  minAgeMs?: number;
  /** Only entries dead-lettered at most this long ago (#891). */
  maxAgeMs?: number;
  /** Only entries with at least this many attempts in the current cycle. */
  minAttempts?: number;
  /** Only entries with at most this many attempts in the current cycle. */
  maxAttempts?: number;
  /** Clock override for age filters (tests). */
  nowMs?: number;
  /** Maximum entries to select (default 100, hard cap {@link REPLAY_MAX_LIMIT}). */
  limit?: number;
}

export interface DeadLetterEntry {
  intent_id: number;
  consumer_id: string;
  event_id: string;
  idempotency_key: string;
  name: string;
  stream_id: string | null;
  attempts: number;
  dead_reason: string | null;
  /** Always secret-redacted (#891): the DLQ never echoes raw errors. */
  last_error: string | null;
  /** When the entry dead-lettered; null for pre-#891 rows. */
  dead_at: string | null;
  /** Age of the dead-letter entry in ms at listing time. */
  age_ms: number;
  /** Times this intent has dead-lettered across replays. */
  dead_cycles: number;
  /** Consumer status: replay is held while `disabled` (paused) or missing. */
  consumer_status: "active" | "disabled" | "missing";
}

export type ReplayOutcome = "delivered" | "pending" | "dead" | "skipped" | "held";

export interface ReplayResult extends DeadLetterEntry {
  outcome: ReplayOutcome;
}

export interface ReplaySummary {
  mode: "dry-run" | "execute";
  /** Dead-letter entries selected by the filter. */
  selected: number;
  /** Entries actually reset to pending (always 0 in dry-run). */
  replayed: number;
  delivered: number;
  /** Replayed but not (yet) delivered: scheduled for retry. */
  pending: number;
  /** Replayed and dead-lettered again. */
  dead: number;
  /** Selected but no longer dead when replay ran (lost a race / already replayed). */
  skipped: number;
  /**
   * Matching entries held back because their consumer is paused (disabled)
   * or deleted — the documented paused-consumer rule (#891): held entries
   * stay dead-lettered and are never dispatched until the consumer is
   * re-enabled. `selected` counts only entries that would/did replay, so
   * `selected + held` is the exact filtered match count.
   */
  held: number;
  destinations: string[];
  event_ids: string[];
  entries: ReplayResult[];
}

/** Hard ceiling so a typo cannot select an unbounded slice of the DLQ. */
export const REPLAY_MAX_LIMIT = 1000;
const DEFAULT_LIMIT = 100;

function toEntry(
  i: OutboxIntent,
  consumerStatus: DeadLetterEntry["consumer_status"],
  nowMs: number
): DeadLetterEntry {
  const deadSince = Date.parse(i.dead_at ?? i.created_at);
  return {
    intent_id: i.id,
    consumer_id: i.consumer_id,
    event_id: i.event_id,
    idempotency_key: i.idempotency_key,
    name: i.name,
    stream_id: i.stream_id,
    attempts: i.attempts,
    dead_reason: i.dead_reason,
    last_error: redactSecretText(i.last_error),
    dead_at: i.dead_at,
    age_ms: Number.isFinite(deadSince) ? Math.max(0, nowMs - deadSince) : 0,
    dead_cycles: i.dead_cycles,
    consumer_status: consumerStatus,
  };
}

function matchesFilter(i: OutboxIntent, filter: DeadLetterFilter, nowMs: number): boolean {
  if (filter.reason && i.dead_reason !== filter.reason) return false;
  if (filter.minAttempts !== undefined && i.attempts < filter.minAttempts) return false;
  if (filter.maxAttempts !== undefined && i.attempts > filter.maxAttempts) return false;
  if (filter.minAgeMs !== undefined || filter.maxAgeMs !== undefined) {
    const ageMs = Math.max(0, nowMs - Date.parse(i.dead_at ?? i.created_at));
    if (filter.minAgeMs !== undefined && ageMs < filter.minAgeMs) return false;
    if (filter.maxAgeMs !== undefined && ageMs > filter.maxAgeMs) return false;
  }
  return true;
}

/** Lists dead-lettered intents matching the filter, oldest first. Read-only. */
export function listDeadLetters(store: OutboxStore, filter: DeadLetterFilter = {}): DeadLetterEntry[] {
  const limit = Math.min(REPLAY_MAX_LIMIT, Math.max(1, filter.limit ?? DEFAULT_LIMIT));
  const nowMs = filter.nowMs ?? Date.now();
  const consumerStatus = new Map(store.listConsumers().map((c) => [c.id, c.status]));
  const eventIds = filter.eventIds && filter.eventIds.length > 0 ? new Set(filter.eventIds) : null;
  const intentIds = filter.intentIds && filter.intentIds.length > 0 ? new Set(filter.intentIds) : null;
  const out: DeadLetterEntry[] = [];

  // Page through the DLQ (ordered by intent id) so post-filters on event id /
  // reason cannot be starved by the SQL LIMIT.
  const pageSize = REPLAY_MAX_LIMIT;
  let seen = 0;
  for (;;) {
    const page = store.listIntents({ state: "dead", consumerId: filter.consumerId, limit: pageSize + seen });
    const fresh = page.slice(seen);
    for (const intent of fresh) {
      if (eventIds && !eventIds.has(intent.event_id)) continue;
      if (intentIds && !intentIds.has(intent.id)) continue;
      if (!matchesFilter(intent, filter, nowMs)) continue;
      out.push(toEntry(intent, consumerStatus.get(intent.consumer_id) ?? "missing", nowMs));
      if (out.length >= limit) return out;
    }
    if (fresh.length < pageSize) return out;
    seen += fresh.length;
  }
}

function summarise(
  mode: ReplaySummary["mode"],
  entries: ReplayResult[],
  replayed: number
): ReplaySummary {
  const count = (o: ReplayOutcome) => entries.filter((e) => e.outcome === o).length;
  const eligible = entries.filter((e) => e.outcome !== "held");
  return {
    mode,
    selected: eligible.length,
    replayed,
    delivered: count("delivered"),
    pending: count("pending"),
    dead: count("dead"),
    skipped: count("skipped"),
    held: count("held"),
    destinations: [...new Set(eligible.map((e) => e.consumer_id))].sort(),
    event_ids: [...new Set(eligible.map((e) => e.event_id))],
    entries,
  };
}

export interface ReplayOptions {
  filter?: DeadLetterFilter;
  /** Dry-run is the default; replay only happens when this is true. */
  execute?: boolean;
  /** Required when `execute` is true; used to re-dispatch through the normal path. */
  dispatcher?: OutboxDispatcher;
  /** Audit actor recorded for an executed replay (#891); omit for no audit row. */
  actor?: string;
  /** Replay-storm guard consulted before an executed replay (#891). */
  rateLimiter?: FixedWindowRateLimiter;
}

/** Thrown when a DLQ control exceeds its rate limit; nothing was changed. */
export class DlqRateLimitError extends Error {
  constructor(readonly retryAfterMs: number) {
    super("DLQ replay rate limit exceeded");
    this.name = "DlqRateLimitError";
  }
}

/**
 * Fixed-window limiter for DLQ controls (#891): at most `maxPerWindow`
 * executed operations per `windowMs`, so a scripted replay/purge loop
 * cannot storm consumers. Dry-runs never consult it.
 */
export class FixedWindowRateLimiter {
  private windowStart = 0;
  private count = 0;

  constructor(
    private readonly maxPerWindow: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now
  ) {}

  /** Consume one slot; throws {@link DlqRateLimitError} when exhausted. */
  acquire(): void {
    const nowMs = this.now();
    if (nowMs - this.windowStart >= this.windowMs) {
      this.windowStart = nowMs;
      this.count = 0;
    }
    if (this.count >= this.maxPerWindow) {
      throw new DlqRateLimitError(Math.max(0, this.windowStart + this.windowMs - nowMs));
    }
    this.count += 1;
  }
}

/**
 * Operator dead-letter replay.
 *
 * - Dry-run (default): selects and reports; writes nothing.
 * - Execute: each selected intent goes dead → pending via the guarded
 *   `replayIntent` transition (fresh retry budget), then the normal
 *   `OutboxDispatcher` re-dispatches it. Idempotency keys, claim guards,
 *   backoff and metrics are therefore exactly the regular dispatch path.
 *
 * Replay is idempotent: a delivered intent is no longer `dead`, so selecting
 * it again yields nothing, and a stale selection resets nothing.
 */
export async function replayDeadLetters(store: OutboxStore, opts: ReplayOptions = {}): Promise<ReplaySummary> {
  const matched = listDeadLetters(store, opts.filter);
  // Paused-consumer rule: entries whose consumer is disabled (paused) or
  // deleted are held in the DLQ, never reset or dispatched.
  const held = matched.filter((e) => e.consumer_status !== "active");
  const selected = matched.filter((e) => e.consumer_status === "active");
  if (!opts.execute) {
    return summarise(
      "dry-run",
      matched.map((e) => ({
        ...e,
        outcome: e.consumer_status === "active" ? ("pending" as const) : ("held" as const),
      })),
      0
    );
  }
  if (!opts.dispatcher) throw new Error("replayDeadLetters: execute mode requires a dispatcher");
  opts.rateLimiter?.acquire();

  // Guarded dead -> pending transition: of two concurrent replays of the
  // same entry exactly one wins the reset; the loser reports it skipped.
  const reset = new Set<number>();
  for (const entry of selected) {
    if (store.replayIntent(entry.intent_id, { resetAttempts: true })) reset.add(entry.intent_id);
  }
  if (reset.size > 0) await opts.dispatcher.drainAll();

  const results: ReplayResult[] = matched.map((entry) => {
    if (entry.consumer_status !== "active") return { ...entry, outcome: "held" as const };
    if (!reset.has(entry.intent_id)) return { ...entry, outcome: "skipped" as const };
    const state = store.getIntent(entry.intent_id)?.state;
    const outcome: ReplayOutcome =
      state === "delivered" ? "delivered" : state === "dead" ? "dead" : "pending";
    return { ...entry, outcome };
  });
  const summary = summarise("execute", results, reset.size);
  if (opts.actor !== undefined) {
    store.recordDlqAudit("replay_batch", opts.actor, {
      selected: summary.selected,
      replayed: summary.replayed,
      delivered: summary.delivered,
      dead: summary.dead,
      held: summary.held,
      skipped: summary.skipped,
      intent_ids: [...reset].sort((a, b) => a - b),
      filter: auditFilter(opts.filter),
    });
  }
  return summary;
}

/** Secret-free filter echo for audit rows. */
export function auditFilter(filter: DeadLetterFilter = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (filter.consumerId !== undefined) out.consumer_id = filter.consumerId;
  if (filter.reason !== undefined) out.reason = filter.reason;
  if (filter.eventIds !== undefined) out.event_ids = filter.eventIds;
  if (filter.intentIds !== undefined) out.intent_ids = filter.intentIds;
  if (filter.minAgeMs !== undefined) out.min_age_ms = filter.minAgeMs;
  if (filter.maxAgeMs !== undefined) out.max_age_ms = filter.maxAgeMs;
  if (filter.minAttempts !== undefined) out.min_attempts = filter.minAttempts;
  if (filter.maxAttempts !== undefined) out.max_attempts = filter.maxAttempts;
  if (filter.limit !== undefined) out.limit = filter.limit;
  return out;
}

/** Human-readable report for the CLI. */
export function formatReplaySummary(s: ReplaySummary): string {
  const lines: string[] = [];
  lines.push(
    s.mode === "dry-run"
      ? `DRY RUN — nothing was changed. ${s.selected} dead-letter entr${s.selected === 1 ? "y" : "ies"} would be re-dispatched.`
      : `REPLAY — ${s.replayed} of ${s.selected} selected entr${s.selected === 1 ? "y" : "ies"} re-dispatched.`
  );
  lines.push(`destinations: ${s.destinations.length > 0 ? s.destinations.join(", ") : "(none)"}`);
  lines.push(`event ids:    ${s.event_ids.length > 0 ? s.event_ids.join(", ") : "(none)"}`);
  if (s.held > 0) {
    lines.push(`held:         ${s.held} entr${s.held === 1 ? "y" : "ies"} for paused/missing consumers (not replayed)`);
  }
  if (s.mode === "execute") {
    lines.push(
      `outcome:      delivered=${s.delivered} pending-retry=${s.pending} dead-again=${s.dead} skipped=${s.skipped}`
    );
  }
  for (const e of s.entries) {
    const tail = s.mode === "execute" ? ` -> ${e.outcome}` : "";
    lines.push(
      `  #${e.intent_id} ${e.consumer_id} ${e.event_id} (${e.name}) reason=${e.dead_reason ?? "-"} attempts=${e.attempts}${tail}`
    );
  }
  if (s.mode === "dry-run" && s.selected > 0) lines.push("Re-run with --execute to replay these entries.");
  return lines.join("\n");
}
