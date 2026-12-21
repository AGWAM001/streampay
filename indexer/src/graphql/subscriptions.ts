/**
 * GraphQL subscriptions: plan preparation + fan-out hub (#894).
 *
 * Event source. There is no second event bus. The store's existing
 * post-commit `"event"` emission is used only as a wake-up signal; the data is
 * always read back from the transactional outbox journal, whose `seq` is the
 * ordering and resume cursor. Consequences:
 *   - ordered per stream (and globally) because delivery follows `seq`;
 *   - at-least-once with a unique, totally ordered event id (`lifecycle.ts`);
 *   - resume = read the journal after the client's last id, then go live in the
 *     same synchronous step as the last read, so there is no gap and no
 *     duplicate beyond the at-least-once contract;
 *   - the hub never blocks ingest: the emit handler only schedules a pump.
 *
 * Backpressure. Each subscriber has a bounded buffer. A subscriber whose
 * transport is not draining and whose buffer fills is disconnected with reason
 * `slow_consumer` (it can reconnect with its last id and resume gap-free);
 * nobody else is affected. Catch-up never buffers more than one page, because
 * the next page is only read once the previous one has been written.
 */
import type { StreamStore } from "../store.js";
import { GraphQLExecutionError, MAX_COMPLEXITY, MAX_DEPTH } from "./executor.js";
import { PERSISTED_SUBSCRIPTIONS, getPersistedSubscription } from "./persisted.js";
import {
  parseGraphQLSubscription,
  queryComplexity,
  queryDepth,
  resolveArgs,
  type FieldNode,
} from "./parser.js";
import {
  BoundedEventBuffer,
  CURSOR_ROW_DONE,
  LIFECYCLE_TYPES,
  compareCursor,
  expandJournalRow,
  isLifecycleType,
  matchesSubscription,
  sourceNamesFor,
  type LifecycleCursor,
  type LifecycleEvent,
  type LifecycleScope,
  type LifecycleType,
  type StreamParties,
} from "./lifecycle.js";

export const DEFAULT_MAX_SUBSCRIPTIONS_PER_TENANT = 10;
export const DEFAULT_MAX_BUFFERED_EVENTS = 100;
export const DEFAULT_PAGE_SIZE = 100;
export const DEFAULT_MAX_PAGES_PER_TICK = 20;

/** Fields selectable on `StreamLifecycleEvent` (all scalars). */
export const LIFECYCLE_EVENT_FIELDS: readonly string[] = [
  "id", "seq", "eventId", "streamId", "type", "ledger", "ledgerClosedAt", "payload",
];

const STELLAR_ADDRESS = /^[GCB][A-Z2-7]{55}$/;

// ── Plan preparation ─────────────────────────────────────────────────────────

export interface SubscriptionPlan {
  queryId: string;
  /** Response key: the root field's alias, else its name. */
  responseKey: string;
  scope: LifecycleScope;
  /** null = all lifecycle types. */
  types: ReadonlySet<LifecycleType> | null;
  selections: FieldNode[];
  /** Static cost charged once at setup. */
  complexity: number;
}

export interface PrepareOptions {
  maxDepth?: number;
  maxComplexity?: number;
  /** Test seam: Stellar address shape check. */
  addressPattern?: RegExp;
}

/**
 * Resolve an allowlisted subscription + variables into a validated plan.
 * Throws `GraphQLExecutionError(…, 400)` for unknown ids, bad variables and
 * depth/complexity violations. Does not charge the rate budget (the caller
 * charges `plan.complexity` once, after the connection cap check).
 */
export function prepareSubscription(
  queryId: string,
  variables: Record<string, unknown>,
  options: PrepareOptions = {}
): SubscriptionPlan {
  const text = getPersistedSubscription(queryId);
  if (!text) throw new GraphQLExecutionError(`unknown persisted subscription: ${queryId}`, 400);
  const parsed = parseGraphQLSubscription(text);
  const maxDepth = options.maxDepth ?? MAX_DEPTH;
  const maxComplexity = options.maxComplexity ?? MAX_COMPLEXITY;
  const depth = queryDepth(parsed.selections);
  if (depth > maxDepth) throw new GraphQLExecutionError(`subscription depth ${depth} exceeds limit ${maxDepth}`, 400);
  const complexity = queryComplexity(parsed.selections);
  if (complexity > maxComplexity) {
    throw new GraphQLExecutionError(`subscription complexity ${complexity} exceeds limit ${maxComplexity}`, 400);
  }
  if (parsed.selections.length !== 1) {
    throw new GraphQLExecutionError("a subscription must have exactly one root field", 400);
  }
  const root = parsed.selections[0];
  const args = resolveArgs(root.args, variables);

  let scope: LifecycleScope;
  if (root.name === "streamLifecycle") {
    const raw = args.streamId;
    const id = typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : raw;
    if (typeof id !== "string" || !/^\d+$/.test(id)) {
      throw new GraphQLExecutionError("streamId must be an unsigned integer", 400);
    }
    scope = { kind: "stream", streamId: id };
  } else if (root.name === "addressLifecycle") {
    const address = args.address;
    if (typeof address !== "string" || !(options.addressPattern ?? STELLAR_ADDRESS).test(address)) {
      throw new GraphQLExecutionError("address must be a valid Stellar address", 400);
    }
    scope = { kind: "address", address };
  } else {
    throw new GraphQLExecutionError(`unknown subscription field '${root.name}'`, 400);
  }

  let types: Set<LifecycleType> | null = null;
  if (args.types !== undefined && args.types !== null) {
    if (!Array.isArray(args.types) || args.types.length === 0) {
      throw new GraphQLExecutionError(`types must be a non-empty list of: ${LIFECYCLE_TYPES.join(", ")}`, 400);
    }
    types = new Set<LifecycleType>();
    for (const t of args.types) {
      if (!isLifecycleType(t)) {
        throw new GraphQLExecutionError(`unknown lifecycle type ${JSON.stringify(t)}; expected one of: ${LIFECYCLE_TYPES.join(", ")}`, 400);
      }
      types.add(t);
    }
  }

  for (const field of root.selections ?? []) {
    if (!LIFECYCLE_EVENT_FIELDS.includes(field.name) || field.selections) {
      throw new GraphQLExecutionError(`unknown field '${field.name}' on StreamLifecycleEvent`, 400);
    }
  }
  return {
    queryId,
    responseKey: root.alias ?? root.name,
    scope,
    types,
    selections: root.selections ?? [],
    complexity: Math.max(1, complexity),
  };
}

// ── Hub ──────────────────────────────────────────────────────────────────────

export type CloseReason = "server_shutdown" | "slow_consumer";

/** Transport adapter. The hub never touches sockets; tests use an in-process sink. */
export interface SubscriberSink {
  /** Deliver one event. Return false when the transport is backpressured. */
  send(event: LifecycleEvent): boolean;
  /** Register the callback fired when a backpressured transport can accept more. */
  onDrain(callback: () => void): void;
  /** Terminal: tell the client why, then close the transport. */
  close(reason: CloseReason): void;
}

export class SubscriptionLimitError extends Error {
  readonly status = 429;
  readonly code = "subscription_cap_exceeded";
  constructor(tenant: string, limit: number) {
    super(`tenant ${tenant} already has ${limit} active subscriptions (limit ${limit}); close one and retry`);
  }
}

export class InvalidResumeCursorError extends Error {
  readonly status = 400;
  readonly code = "invalid_resume_cursor";
  constructor(message: string) {
    super(message);
  }
}

export interface SubscriptionHubOptions {
  maxSubscriptionsPerTenant?: number;
  /** Per-subscriber buffer capacity, events. */
  maxBufferedEvents?: number;
  /** Journal rows read per page (fan-out and catch-up). */
  pageSize?: number;
  /** Fan-out pages per event-loop tick before yielding. */
  maxPagesPerTick?: number;
}

export interface SubscribeRequest {
  tenant: string;
  scope: LifecycleScope;
  types: ReadonlySet<LifecycleType> | null;
  /** Last event id the client saw; absent = live only. */
  resumeFrom?: LifecycleCursor;
}

export interface SubscriptionHandle {
  readonly id: number;
  unsubscribe(): void;
}

export interface HubStats {
  active: number;
  byTenant: Record<string, number>;
  /** Highest buffer depth any subscriber has reached (bound check for tests/ops). */
  peakBufferDepth: number;
  slowConsumerDisconnects: number;
  tail: number;
}

interface Subscriber {
  id: number;
  tenant: string;
  scope: LifecycleScope;
  types: ReadonlySet<LifecycleType> | null;
  /** Last position fully enqueued. Events at or before it are never enqueued again. */
  cursor: LifecycleCursor;
  mode: "catchup" | "live";
  buffer: BoundedEventBuffer;
  sink: SubscriberSink;
  waitingDrain: boolean;
  closed: boolean;
}

export class SubscriptionHub {
  private readonly subscribers = new Map<number, Subscriber>();
  private readonly byTenant = new Map<string, Set<number>>();
  private readonly maxPerTenant: number;
  private readonly maxBuffered: number;
  private readonly pageSize: number;
  private readonly maxPagesPerTick: number;
  private nextId = 1;
  private tail: number;
  private pumpScheduled = false;
  private closed = false;
  private peakBufferDepth = 0;
  private slowDisconnects = 0;

  constructor(
    private readonly store: StreamStore,
    options: SubscriptionHubOptions = {}
  ) {
    this.maxPerTenant = options.maxSubscriptionsPerTenant ?? DEFAULT_MAX_SUBSCRIPTIONS_PER_TENANT;
    this.maxBuffered = options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
    this.pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    this.maxPagesPerTick = options.maxPagesPerTick ?? DEFAULT_MAX_PAGES_PER_TICK;
    // Start at the current journal tip: the hub fans out only what is ingested
    // from here on; anything earlier reaches clients through resume.
    this.tail = store.outbox.journalTip().seq;
    store.on("event", this.onStoreEvent);
  }

  /** Throws `SubscriptionLimitError` when the tenant is at its cap. */
  assertCapacity(tenant: string): void {
    if (this.closed) throw new GraphQLExecutionError("server is shutting down", 503);
    if ((this.byTenant.get(tenant)?.size ?? 0) >= this.maxPerTenant) {
      throw new SubscriptionLimitError(tenant, this.maxPerTenant);
    }
  }

  /**
   * A cursor ahead of the journal cannot have come from this journal (database
   * reset, wrong environment); resuming from it would silently skip events, so
   * it is rejected.
   */
  assertResumable(cursor: LifecycleCursor): void {
    const tip = this.store.outbox.journalTip().seq;
    if (cursor.seq > tip) {
      throw new InvalidResumeCursorError(
        `resume cursor ${cursor.seq}:${cursor.sub} is ahead of the journal (tip ${tip}); resubscribe without a cursor`
      );
    }
  }

  /**
   * Register a subscriber. Synchronous and side-effect free on the transport:
   * nothing is sent until a later tick, so the caller can write response
   * headers right after this returns.
   */
  subscribe(request: SubscribeRequest, sink: SubscriberSink): SubscriptionHandle {
    this.assertCapacity(request.tenant);
    let cursor: LifecycleCursor;
    let mode: Subscriber["mode"];
    if (request.resumeFrom) {
      this.assertResumable(request.resumeFrom);
      cursor = request.resumeFrom;
      mode = "catchup";
    } else {
      // Live only: events journalled after this instant. Rows already in the
      // journal but not yet fanned out are at or below the tip and are skipped
      // by the cursor guard, so "after subscribe" holds exactly.
      cursor = { seq: this.store.outbox.journalTip().seq, sub: CURSOR_ROW_DONE };
      mode = "live";
    }
    const sub: Subscriber = {
      id: this.nextId++,
      tenant: request.tenant,
      scope: request.scope,
      types: request.types,
      cursor,
      mode,
      buffer: new BoundedEventBuffer(this.maxBuffered),
      sink,
      waitingDrain: false,
      closed: false,
    };
    sink.onDrain(() => {
      sub.waitingDrain = false;
      this.advance(sub);
    });
    this.subscribers.set(sub.id, sub);
    let tenantSet = this.byTenant.get(sub.tenant);
    if (!tenantSet) this.byTenant.set(sub.tenant, (tenantSet = new Set()));
    tenantSet.add(sub.id);
    if (mode === "catchup") setImmediate(() => this.advance(sub));
    return { id: sub.id, unsubscribe: () => this.remove(sub) };
  }

  stats(): HubStats {
    const byTenant: Record<string, number> = {};
    for (const [tenant, ids] of this.byTenant) byTenant[tenant] = ids.size;
    return {
      active: this.subscribers.size,
      byTenant,
      peakBufferDepth: this.peakBufferDepth,
      slowConsumerDisconnects: this.slowDisconnects,
      tail: this.tail,
    };
  }

  /** Clean shutdown: tell every subscriber, close their transports, stop listening. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.store.off("event", this.onStoreEvent);
    for (const sub of [...this.subscribers.values()]) this.disconnect(sub, "server_shutdown");
  }

  // ── fan-out ────────────────────────────────────────────────────────────────

  private readonly onStoreEvent = (): void => {
    // Never do work inside the ingest emit: just schedule one pump.
    if (this.closed || this.pumpScheduled) return;
    this.pumpScheduled = true;
    setImmediate(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  };

  /** Read journal rows past `tail` once and hand them to every live subscriber, in seq order. */
  private pump(): void {
    if (this.closed) return;
    const outbox = this.store.outbox;
    const partiesCache = new Map<string, StreamParties | undefined>();
    const parties = (streamId: string): StreamParties | undefined => {
      if (!partiesCache.has(streamId)) {
        const stream = this.store.getStream(streamId);
        partiesCache.set(streamId, stream ? { sender: stream.sender, recipient: stream.recipient } : undefined);
      }
      return partiesCache.get(streamId);
    };
    for (let pages = 0; pages < this.maxPagesPerTick; pages++) {
      if (!this.hasLive()) {
        // Nobody to fan out to: just keep the tail current.
        this.tail = Math.max(this.tail, outbox.journalTip().seq);
        return;
      }
      const rows = outbox.journalAfterSeq(this.tail, this.pageSize);
      if (rows.length === 0) return;
      for (const row of rows) {
        this.tail = row.seq;
        for (const event of expandJournalRow(row, (id, seq) => outbox.depositBeforeSeq(id, seq))) {
          for (const sub of [...this.subscribers.values()]) {
            if (sub.closed || sub.mode !== "live") continue;
            if (compareCursor(event, sub.cursor) <= 0) continue;
            if (!matchesSubscription(event, sub.scope, sub.types, parties)) continue;
            this.enqueue(sub, event);
          }
        }
      }
      if (rows.length < this.pageSize) return;
    }
    // Large burst: yield to the event loop, then continue from `tail`.
    this.onStoreEvent();
  }

  private hasLive(): boolean {
    for (const sub of this.subscribers.values()) if (!sub.closed && sub.mode === "live") return true;
    return false;
  }

  private enqueue(sub: Subscriber, event: LifecycleEvent): void {
    if (!sub.buffer.push(event)) {
      this.slowDisconnects++;
      this.disconnect(sub, "slow_consumer");
      return;
    }
    sub.cursor = { seq: event.seq, sub: event.sub };
    this.peakBufferDepth = Math.max(this.peakBufferDepth, sub.buffer.length);
    this.flush(sub);
  }

  // ── per-subscriber delivery ────────────────────────────────────────────────

  /** Write buffered events until the transport pushes back. */
  private flush(sub: Subscriber): void {
    while (!sub.closed && !sub.waitingDrain) {
      const event = sub.buffer.shift();
      if (!event) return;
      let ok = true;
      try {
        ok = sub.sink.send(event);
      } catch {
        this.remove(sub);
        return;
      }
      if (!ok) sub.waitingDrain = true;
    }
  }

  /** Flush, then (catch-up only) read the next journal page once the buffer is empty. */
  private advance(sub: Subscriber): void {
    if (sub.closed) return;
    this.flush(sub);
    while (!sub.closed && !sub.waitingDrain && sub.mode === "catchup" && sub.buffer.length === 0) {
      this.readCatchupPage(sub);
      this.flush(sub);
    }
  }

  /**
   * One synchronous catch-up step. When a read returns fewer rows than asked
   * for, the subscriber has reached the end of the journal *as of this read*;
   * switching to live in the same step is what closes the gap: any row
   * committed afterwards is > everything read here and reaches the subscriber
   * through the pump.
   */
  private readCatchupPage(sub: Subscriber): void {
    // Each row yields at most two events, so a page of capacity/2 rows can
    // never overflow an empty buffer.
    const limit = Math.max(1, Math.min(this.pageSize, Math.floor(this.maxBuffered / 2)));
    const outbox = this.store.outbox;
    const rows = outbox.journalForScopeAfterSeq({
      streamId: sub.scope.kind === "stream" ? sub.scope.streamId : undefined,
      address: sub.scope.kind === "address" ? sub.scope.address : undefined,
      names: sourceNamesFor(sub.types),
      // A cursor mid-row (e.g. `7:0`, with the derived COMPLETED still owed)
      // re-reads that row; the cursor comparison below drops what the client
      // already has. A finished row is not re-read, so every page advances.
      afterSeq: sub.cursor.sub === CURSOR_ROW_DONE ? sub.cursor.seq : Math.max(0, sub.cursor.seq - 1),
      limit,
    });
    for (const row of rows) {
      for (const event of expandJournalRow(row, (id, seq) => outbox.depositBeforeSeq(id, seq))) {
        if (compareCursor(event, sub.cursor) <= 0) continue;
        // Scope is already enforced by the SQL, so no party lookup is needed here.
        if (sub.types !== null && !sub.types.has(event.type)) continue;
        sub.buffer.push(event);
        sub.cursor = { seq: event.seq, sub: event.sub };
      }
      if (compareCursor({ seq: row.seq, sub: CURSOR_ROW_DONE }, sub.cursor) > 0) {
        sub.cursor = { seq: row.seq, sub: CURSOR_ROW_DONE };
      }
    }
    this.peakBufferDepth = Math.max(this.peakBufferDepth, sub.buffer.length);
    if (rows.length < limit) sub.mode = "live";
  }

  // ── teardown ───────────────────────────────────────────────────────────────

  private disconnect(sub: Subscriber, reason: CloseReason): void {
    if (sub.closed) return;
    this.remove(sub);
    try {
      sub.sink.close(reason);
    } catch {
      // A transport that fails to close cleanly must not affect anyone else.
    }
  }

  private remove(sub: Subscriber): void {
    if (sub.closed) return;
    sub.closed = true;
    sub.buffer.clear();
    this.subscribers.delete(sub.id);
    const set = this.byTenant.get(sub.tenant);
    if (set) {
      set.delete(sub.id);
      if (set.size === 0) this.byTenant.delete(sub.tenant);
    }
  }
}

/** Boot-time check that every allowlisted subscription parses and fits the limits. */
export function validatePersistedSubscriptions(
  maxDepth: number = MAX_DEPTH,
  maxComplexity: number = MAX_COMPLEXITY
): Array<{ queryId: string; depth: number; complexity: number }> {
  return Object.entries(PERSISTED_SUBSCRIPTIONS).map(([queryId, text]) => {
    const parsed = parseGraphQLSubscription(text);
    const depth = queryDepth(parsed.selections);
    const complexity = queryComplexity(parsed.selections);
    if (depth > maxDepth) throw new GraphQLExecutionError(`persisted subscription ${queryId} depth ${depth} exceeds limit ${maxDepth}`, 400);
    if (complexity > maxComplexity) throw new GraphQLExecutionError(`persisted subscription ${queryId} complexity ${complexity} exceeds limit ${maxComplexity}`, 400);
    return { queryId, depth, complexity };
  });
}
