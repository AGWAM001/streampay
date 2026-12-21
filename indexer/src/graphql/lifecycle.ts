/**
 * Stream lifecycle events for GraphQL subscriptions (#894).
 *
 * Pure logic, no I/O, so filter matching, the resume cursor and the buffer
 * policy are unit-testable on their own. The event source is the existing
 * transactional outbox journal (`outbox_events`); nothing here is a second
 * event bus.
 *
 * Lifecycle types and the journal events they come from:
 *   CREATED    <- stream_created
 *   WITHDRAWN  <- withdrawn
 *   TOPPED_UP  <- stream_topped_up
 *   CANCELLED  <- stream_cancelled
 *   COMPLETED  <- derived from `withdrawn`: the withdrawal that brings
 *                 `withdrawn_total` up to the stream's deposit.
 * The contract emits no "completed" event (and contracts are out of scope),
 * so COMPLETED is derived deterministically from journal data. A completing
 * withdrawal therefore yields two lifecycle events, WITHDRAWN then COMPLETED.
 *
 * Event id / resume cursor: `"<seq>:<n>"`. `seq` is the journal's monotonic
 * row sequence, `n` orders the (at most two) lifecycle events of one journal
 * row (0 = the row's own event, 1 = the derived COMPLETED). Ids are unique,
 * totally ordered, and ordered consistently per stream, so a client dedupes on
 * `id` and resumes by presenting the last id it saw.
 */
import { EVENT_KEYS } from "../generated/events.js";
import type { JournalRow } from "../outbox/types.js";

export const LIFECYCLE_TYPES = ["CREATED", "WITHDRAWN", "TOPPED_UP", "CANCELLED", "COMPLETED"] as const;
export type LifecycleType = (typeof LIFECYCLE_TYPES)[number];

/** Journal event name each lifecycle type is read from. */
export const LIFECYCLE_SOURCE_NAME: Record<LifecycleType, string> = {
  CREATED: EVENT_KEYS.StreamCreated,
  WITHDRAWN: EVENT_KEYS.Withdrawn,
  TOPPED_UP: EVENT_KEYS.StreamToppedUp,
  CANCELLED: EVENT_KEYS.StreamCancelled,
  COMPLETED: EVENT_KEYS.Withdrawn,
};

export function isLifecycleType(value: unknown): value is LifecycleType {
  return typeof value === "string" && (LIFECYCLE_TYPES as readonly string[]).includes(value);
}

/** Distinct journal event names needed to serve a type filter (null = all types). */
export function sourceNamesFor(types: ReadonlySet<LifecycleType> | null): string[] {
  const wanted = types === null ? LIFECYCLE_TYPES : [...types];
  return [...new Set(wanted.map((t) => LIFECYCLE_SOURCE_NAME[t]))];
}

export interface LifecycleEvent {
  /** `"<seq>:<n>"`: the dedupe key and the SSE `id` / resume cursor. */
  id: string;
  seq: number;
  /** Order within one journal row (0 or 1). */
  sub: number;
  /** On-chain event id (the journal's `event_id`). */
  eventId: string;
  streamId: string;
  type: LifecycleType;
  ledger: number;
  ledgerClosedAt: string;
  payload: Record<string, unknown>;
}

// ── Resume cursor ────────────────────────────────────────────────────────────

export interface LifecycleCursor {
  seq: number;
  sub: number;
}

/** Cursor value meaning "everything in this journal row has been seen". */
export const CURSOR_ROW_DONE = 9;

export function encodeCursor(cursor: LifecycleCursor): string {
  return `${cursor.seq}:${cursor.sub}`;
}

/** Strict parse; returns null for anything that is not a cursor this server issued. */
export function parseCursor(raw: string): LifecycleCursor | null {
  const m = /^(\d{1,15}):(\d)$/.exec(raw);
  if (!m) return null;
  const seq = Number(m[1]);
  return Number.isSafeInteger(seq) ? { seq, sub: Number(m[2]) } : null;
}

export function compareCursor(a: LifecycleCursor, b: LifecycleCursor): number {
  return a.seq !== b.seq ? a.seq - b.seq : a.sub - b.sub;
}

// ── Journal row -> lifecycle events ──────────────────────────────────────────

function toBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  return null;
}

/**
 * Expand one journal row into its lifecycle events (empty for any other
 * event name). `depositBeforeSeq` is only consulted for `withdrawn` rows.
 */
export function expandJournalRow(
  row: JournalRow,
  depositBeforeSeq: (streamId: string, seq: number) => string | null
): LifecycleEvent[] {
  if (row.stream_id === null) return [];
  const make = (type: LifecycleType, sub: number): LifecycleEvent => ({
    id: encodeCursor({ seq: row.seq, sub }),
    seq: row.seq,
    sub,
    eventId: row.event_id,
    streamId: row.stream_id as string,
    type,
    ledger: row.ledger,
    ledgerClosedAt: row.ledger_closed_at,
    payload: row.payload,
  });
  switch (row.name) {
    case EVENT_KEYS.StreamCreated:
      return [make("CREATED", 0)];
    case EVENT_KEYS.StreamToppedUp:
      return [make("TOPPED_UP", 0)];
    case EVENT_KEYS.StreamCancelled:
      return [make("CANCELLED", 0)];
    case EVENT_KEYS.Withdrawn: {
      const out = [make("WITHDRAWN", 0)];
      const total = toBigInt(row.payload.withdrawn_total);
      const deposit = toBigInt(depositBeforeSeq(row.stream_id, row.seq));
      if (total !== null && deposit !== null && deposit > 0n && total >= deposit) out.push(make("COMPLETED", 1));
      return out;
    }
    default:
      return [];
  }
}

// ── Scope + filter matching ──────────────────────────────────────────────────

export type LifecycleScope = { kind: "stream"; streamId: string } | { kind: "address"; address: string };

export interface StreamParties {
  sender: string | null;
  recipient: string | null;
}

/**
 * Does an event belong to a subscription? `parties` resolves a stream's
 * sender/recipient and is only called for address scopes.
 */
export function matchesSubscription(
  event: LifecycleEvent,
  scope: LifecycleScope,
  types: ReadonlySet<LifecycleType> | null,
  parties: (streamId: string) => StreamParties | undefined
): boolean {
  if (types !== null && !types.has(event.type)) return false;
  if (scope.kind === "stream") return event.streamId === scope.streamId;
  const p = parties(event.streamId);
  return p !== undefined && (p.sender === scope.address || p.recipient === scope.address);
}

// ── Bounded buffer ───────────────────────────────────────────────────────────

/**
 * FIFO with a hard capacity. `push` refuses (returns false) instead of
 * growing, which is how the hub detects a slow consumer; memory per
 * subscriber is therefore bounded by construction.
 */
export class BoundedEventBuffer {
  private items: LifecycleEvent[] = [];
  private head = 0;
  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("buffer capacity must be a positive integer");
  }
  get length(): number {
    return this.items.length - this.head;
  }
  push(event: LifecycleEvent): boolean {
    if (this.length >= this.capacity) return false;
    this.items.push(event);
    return true;
  }
  shift(): LifecycleEvent | undefined {
    if (this.head >= this.items.length) return undefined;
    const event = this.items[this.head++];
    if (this.head > 64 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return event;
  }
  clear(): void {
    this.items = [];
    this.head = 0;
  }
}
