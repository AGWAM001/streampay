import { redactSecretText, redactSecretValue } from "../redaction.js";
import { sanitizeWebhookUrl } from "../privacy.js";
import type { OutboxStore } from "./store.js";
import type { OutboxIntent } from "./types.js";
import {
  REPLAY_MAX_LIMIT,
  auditFilter,
  type DeadLetterFilter,
  type FixedWindowRateLimiter,
} from "./replay.js";

/**
 * Outbox dead-letter queue inspector + controls (#891).
 *
 * Read side: list/detail with consumer/reason/age/attempts filters, counts
 * by reason and oldest-entry age. Every view is redacted — last errors and
 * payloads go through `redaction.ts` secret scrubbing, consumer URLs are
 * masked to origin, and consumer secrets/headers are never selected.
 *
 * Write side: single replay, batch replay (in `replay.ts`, dry-run first)
 * and purge. Purge requires an explicit `confirm: true`; every executed
 * control is audit-logged (`outbox_dlq_audit`) with its actor. Entries for
 * a paused (disabled) or deleted consumer are held, never dispatched.
 */

export interface DlqFilter {
  consumerId?: string;
  /** Exact `dead_reason` (e.g. `max_attempts`, `reorg_retracted`). */
  reason?: string;
  minAgeMs?: number;
  maxAgeMs?: number;
  minAttempts?: number;
  maxAttempts?: number;
  /** Page size (default 50, hard cap {@link REPLAY_MAX_LIMIT}). */
  limit?: number;
  offset?: number;
  /** Clock override for age computation (tests). */
  nowMs?: number;
}

export interface DlqEntryView {
  intent_id: number;
  consumer_id: string;
  consumer_status: "active" | "disabled" | "missing";
  event_id: string;
  idempotency_key: string;
  name: string;
  stream_id: string | null;
  ledger: number;
  attempts: number;
  /** `dead_reason` as stored; `unknown` when the row carries none. */
  reason: string;
  /** Coarse failure class derived from reason + last error. */
  reason_class: string;
  last_error: string | null;
  dead_at: string | null;
  age_ms: number;
  dead_cycles: number;
  created_at: string;
}

export interface DlqEntryDetail extends DlqEntryView {
  consumer: { id: string; status: string; kind: string; url: string | null } | null;
  /** Payload with secrets/addresses redacted — never the raw payload. */
  payload: unknown;
  attempt_history: Array<{
    cycle: number;
    attempt: number;
    outcome: string;
    error: string | null;
    created_at: string;
  }>;
}

export interface DlqListResult {
  entries: DlqEntryView[];
  /** Exact count matching the filter (not just this page). */
  total: number;
  /** Whole-DLQ depth, regardless of filter. */
  depth: number;
  counts_by_reason: Record<string, number>;
  oldest_age_ms: number;
}

/** Coarse failure classification for grouping/filtering dead letters. */
export function classifyDeadReason(reason: string | null, lastError: string | null): string {
  if (reason) return reason;
  const error = (lastError ?? "").toLowerCase();
  if (/timeout|timed out|deadline/.test(error)) return "timeout";
  if (/http 5\d\d|status 5\d\d|\b5\d\d\b/.test(error)) return "http_5xx";
  if (/http 4\d\d|status 4\d\d|\b4\d\d\b/.test(error)) return "http_4xx";
  if (/econn|enotfound|network|socket|fetch failed/.test(error)) return "network";
  return "unknown";
}

function toView(
  intent: OutboxIntent,
  consumerStatus: DlqEntryView["consumer_status"],
  nowMs: number
): DlqEntryView {
  const deadSince = Date.parse(intent.dead_at ?? intent.created_at);
  return {
    intent_id: intent.id,
    consumer_id: intent.consumer_id,
    consumer_status: consumerStatus,
    event_id: intent.event_id,
    idempotency_key: intent.idempotency_key,
    name: intent.name,
    stream_id: intent.stream_id,
    ledger: intent.ledger,
    attempts: intent.attempts,
    reason: intent.dead_reason ?? "unknown",
    reason_class: classifyDeadReason(intent.dead_reason, intent.last_error),
    last_error: redactSecretText(intent.last_error),
    dead_at: intent.dead_at,
    age_ms: Number.isFinite(deadSince) ? Math.max(0, nowMs - deadSince) : 0,
    dead_cycles: intent.dead_cycles,
    created_at: intent.created_at,
  };
}

function consumerStatuses(store: OutboxStore): Map<string, "active" | "disabled"> {
  return new Map(store.listConsumers().map((c) => [c.id, c.status]));
}

/** Filtered DLQ page plus whole-DLQ aggregates. Empty DLQ -> clean empties. */
export function listDlq(store: OutboxStore, filter: DlqFilter = {}): DlqListResult {
  const nowMs = filter.nowMs ?? Date.now();
  const limit = Math.min(REPLAY_MAX_LIMIT, Math.max(1, filter.limit ?? 50));
  const { intents, total } = store.listDeadIntents({ ...filter, limit, nowMs });
  const statuses = consumerStatuses(store);
  const summary = store.dlqSummary(nowMs);
  return {
    entries: intents.map((i) => toView(i, statuses.get(i.consumer_id) ?? "missing", nowMs)),
    total,
    depth: summary.depth,
    counts_by_reason: summary.countsByReason,
    oldest_age_ms: summary.oldestAgeMs,
  };
}

/** One dead entry with redacted payload + attempt history; undefined if not dead/absent. */
export function getDlqEntry(
  store: OutboxStore,
  intentId: number,
  nowMs: number = Date.now()
): DlqEntryDetail | undefined {
  const intent = store.getIntent(intentId);
  if (!intent || intent.state !== "dead") return undefined;
  const consumer = store.getConsumer(intent.consumer_id);
  return {
    ...toView(intent, consumer?.status ?? "missing", nowMs),
    consumer: consumer
      ? {
          id: consumer.id,
          status: consumer.status,
          kind: consumer.kind,
          url: consumer.url === null ? null : sanitizeWebhookUrl(consumer.url),
        }
      : null,
    payload: redactSecretValue(intent.payload),
    attempt_history: store.attemptHistory(intentId).map((h) => ({
      ...h,
      error: redactSecretText(h.error),
    })),
  };
}

export type DlqReplaySingleResult =
  | { status: "replayed"; entry: DlqEntryView }
  | { status: "held"; entry: DlqEntryView }
  | { status: "conflict"; intent_id: number; state: string }
  | { status: "not_found"; intent_id: number };

/**
 * Replay one dead entry (reset to pending for the normal dispatcher).
 * Paused/missing consumer -> `held` (refused, stays dead). Already
 * replayed by someone else -> `conflict` (single winner). Audit-logged.
 */
export function replayDlqEntry(
  store: OutboxStore,
  intentId: number,
  opts: { actor: string; rateLimiter?: FixedWindowRateLimiter; nowMs?: number }
): DlqReplaySingleResult {
  const intent = store.getIntent(intentId);
  if (!intent) return { status: "not_found", intent_id: intentId };
  if (intent.state !== "dead") {
    return { status: "conflict", intent_id: intentId, state: intent.state };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const consumer = store.getConsumer(intent.consumer_id);
  const entry = toView(intent, consumer?.status ?? "missing", nowMs);
  if (!consumer || consumer.status !== "active") {
    store.recordDlqAudit("replay_single_held", opts.actor, {
      intent_id: intentId,
      consumer_id: intent.consumer_id,
      consumer_status: entry.consumer_status,
    });
    return { status: "held", entry };
  }
  opts.rateLimiter?.acquire();
  if (!store.replayIntent(intentId, { resetAttempts: true })) {
    // Lost a concurrent replay race between the read and the guarded reset.
    const state = store.getIntent(intentId)?.state ?? "missing";
    return { status: "conflict", intent_id: intentId, state };
  }
  store.recordDlqAudit("replay_single", opts.actor, {
    intent_id: intentId,
    consumer_id: intent.consumer_id,
    event_id: intent.event_id,
  });
  return { status: "replayed", entry };
}

/** Purge was attempted without the explicit confirmation parameter. */
export class DlqConfirmRequiredError extends Error {
  constructor() {
    super("purge requires explicit confirmation: pass confirm: true");
    this.name = "DlqConfirmRequiredError";
  }
}

export interface DlqPurgeResult {
  purged: number;
  intent_ids: number[];
  /** Entries matching the filter before the purge (exact). */
  matched: number;
  /** Whole-DLQ depth after the purge. */
  depth: number;
  counts_by_reason: Record<string, number>;
}

/**
 * Purge dead entries matching the filter, capped per call. Requires
 * `confirm: true` — anything else throws {@link DlqConfirmRequiredError}
 * and deletes nothing. Audit-logged with actor, filter and purged ids.
 * Purging a paused consumer's entries is allowed (it dispatches nothing).
 */
export function purgeDlq(
  store: OutboxStore,
  filter: DeadLetterFilter,
  opts: { confirm?: unknown; actor: string; rateLimiter?: FixedWindowRateLimiter }
): DlqPurgeResult {
  if (opts.confirm !== true) throw new DlqConfirmRequiredError();
  opts.rateLimiter?.acquire();
  const cap = Math.min(REPLAY_MAX_LIMIT, Math.max(1, filter.limit ?? 100));
  const { intents, total } = store.listDeadIntents({
    consumerId: filter.consumerId,
    reason: filter.reason,
    minAgeMs: filter.minAgeMs,
    maxAgeMs: filter.maxAgeMs,
    minAttempts: filter.minAttempts,
    maxAttempts: filter.maxAttempts,
    eventIds: filter.eventIds,
    intentIds: filter.intentIds,
    limit: cap,
    nowMs: filter.nowMs,
  });
  const selected = intents;
  const purged = store.purgeDeadIntents(selected.map((i) => i.id));
  store.recordDlqAudit("purge", opts.actor, {
    purged: purged.length,
    intent_ids: purged,
    matched: total,
    filter: auditFilter(filter),
  });
  const summary = store.dlqSummary(filter.nowMs ?? Date.now());
  return {
    purged: purged.length,
    intent_ids: purged,
    matched: total,
    depth: summary.depth,
    counts_by_reason: summary.countsByReason,
  };
}
