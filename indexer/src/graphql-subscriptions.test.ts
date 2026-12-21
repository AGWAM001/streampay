/**
 * GraphQL subscriptions for stream lifecycle events (#894).
 *
 * Unit tests: cursor, journal-row mapping, filter matching, buffer policy,
 * parser allowance. Integration tests: an in-process sink against a real
 * `StreamStore` fed with fixture events (no sockets), plus a handful of
 * HTTP/SSE tests for the transport itself.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import { StreamStore } from "./store.js";
import { createApp } from "./index.js";
import { requiredScope } from "./apikeys/middleware.js";
import type { DecodedEvent } from "./types.js";
import {
  BoundedEventBuffer,
  GraphQLExecutionError,
  InvalidResumeCursorError,
  PerTenantRateLimiter,
  SubscriptionHub,
  SubscriptionLimitError,
  compareCursor,
  encodeCursor,
  expandJournalRow,
  matchesSubscription,
  parseCursor,
  parseGraphQLQuery,
  parseGraphQLSubscription,
  prepareSubscription,
  validatePersistedSubscriptions,
  PERSISTED_SUBSCRIPTIONS,
  type CloseReason,
  type LifecycleEvent,
  type LifecycleType,
  type SubscriberSink,
} from "./graphql/index.js";
import type { JournalRow } from "./outbox/types.js";

const SENDER_A = "G" + "A".repeat(55);
const SENDER_B = "G" + "B".repeat(55);
const RECIPIENT = "G" + "C".repeat(55);
const OTHER = "G" + "D".repeat(55);
const TOKEN = "C" + "A".repeat(55);

let ledger = 100;
let counter = 0;
function ev(name: string, streamId: string, data: DecodedEvent["data"]): DecodedEvent {
  const id = `fx-${++counter}`;
  return { id, pagingToken: id, ledger: ++ledger, ledgerClosedAt: "2026-01-01T00:00:00Z", contractId: "C", name, streamId, data };
}
const created = (streamId: string, sender: string, recipient: string, deposit = 1000n): DecodedEvent =>
  ev("stream_created", streamId, { sender, recipient, token: TOKEN, deposit, start_time: 1000n, end_time: 2000n, cancelable: true });
const withdrawn = (streamId: string, total: bigint): DecodedEvent =>
  ev("withdrawn", streamId, { recipient: RECIPIENT, amount: 1n, withdrawn_total: total });
const toppedUp = (streamId: string, newDeposit: bigint): DecodedEvent =>
  ev("stream_topped_up", streamId, { new_deposit: newDeposit });
const cancelled = (streamId: string): DecodedEvent =>
  ev("stream_cancelled", streamId, { cancelled_by: SENDER_A, recipient_amount: 0n, sender_amount: 0n });

const tick = () => new Promise<void>((r) => setImmediate(r));
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await tick();
}
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for condition");
    await tick();
  }
}

interface MemorySink extends SubscriberSink {
  events: LifecycleEvent[];
  closed: CloseReason | undefined;
  /** When blocked, `send` accepts the event but reports backpressure. */
  blocked: boolean;
  /** Fire the transport's drain callback (one buffered event is written per call while blocked). */
  pull(): void;
}
function memorySink(blocked = false): MemorySink {
  let drain: (() => void) | undefined;
  const sink: MemorySink = {
    events: [],
    closed: undefined,
    blocked,
    send(e) {
      sink.events.push(e);
      return !sink.blocked;
    },
    onDrain(cb) {
      drain = cb;
    },
    close(reason) {
      sink.closed = reason;
    },
    pull() {
      drain?.();
    },
  };
  return sink;
}

function newStore(): StreamStore {
  return new StreamStore(":memory:");
}
const stream = (streamId: string) => ({ kind: "stream" as const, streamId });
const address = (a: string) => ({ kind: "address" as const, address: a });

// ── unit: cursor ─────────────────────────────────────────────────────────────

test("resume cursor: encode/parse round-trip, strict parsing, total order", () => {
  assert.equal(encodeCursor({ seq: 12, sub: 1 }), "12:1");
  assert.deepEqual(parseCursor("12:1"), { seq: 12, sub: 1 });
  for (const bad of ["", "12", "12:", ":1", "a:1", "12:10", "-1:0", "1:0 ", "1.5:0", "99999999999999999:0"]) {
    assert.equal(parseCursor(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
  assert.ok(compareCursor({ seq: 2, sub: 0 }, { seq: 1, sub: 1 }) > 0);
  assert.ok(compareCursor({ seq: 1, sub: 0 }, { seq: 1, sub: 1 }) < 0);
  assert.equal(compareCursor({ seq: 3, sub: 1 }, { seq: 3, sub: 1 }), 0);
});

// ── unit: journal row -> lifecycle events ────────────────────────────────────

function row(seq: number, name: string, streamId: string | null, payload: Record<string, unknown>): JournalRow {
  return { seq, event_id: `e${seq}`, stream_id: streamId, name, ledger: 50 + seq, ledger_cursor: `c${seq}`, ledger_closed_at: "t", payload };
}

test("expandJournalRow maps the four contract events and derives COMPLETED", () => {
  const deposit = (): string | null => "1000";
  const types = (r: JournalRow, d: () => string | null = deposit) => expandJournalRow(r, d).map((e) => `${e.type}@${e.id}`);
  assert.deepEqual(types(row(1, "stream_created", "7", {})), ["CREATED@1:0"]);
  assert.deepEqual(types(row(2, "stream_topped_up", "7", {})), ["TOPPED_UP@2:0"]);
  assert.deepEqual(types(row(3, "stream_cancelled", "7", {})), ["CANCELLED@3:0"]);
  // Partial withdrawal: WITHDRAWN only.
  assert.deepEqual(types(row(4, "withdrawn", "7", { withdrawn_total: "999" })), ["WITHDRAWN@4:0"]);
  // Withdrawal that settles the stream: WITHDRAWN then COMPLETED, same row, ordered by sub.
  assert.deepEqual(types(row(5, "withdrawn", "7", { withdrawn_total: "1000" })), ["WITHDRAWN@5:0", "COMPLETED@5:1"]);
  assert.deepEqual(types(row(5, "withdrawn", "7", { withdrawn_total: 1000n })), ["WITHDRAWN@5:0", "COMPLETED@5:1"]);
  // Unknown deposit or zero deposit never completes; other events and stream-less rows map to nothing.
  assert.deepEqual(types(row(6, "withdrawn", "7", { withdrawn_total: "1000" }), () => null), ["WITHDRAWN@6:0"]);
  assert.deepEqual(types(row(6, "withdrawn", "7", { withdrawn_total: "0" }), () => "0"), ["WITHDRAWN@6:0"]);
  assert.deepEqual(types(row(7, "stream_paused", "7", {})), []);
  assert.deepEqual(types(row(8, "stream_created", null, {})), []);
  // Event ids are unique across a run of rows.
  const ids = [1, 2, 3, 4, 5].flatMap((s) => expandJournalRow(row(s, "withdrawn", "7", { withdrawn_total: "1000" }), deposit)).map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
});

// ── unit: filter matching ────────────────────────────────────────────────────

test("matchesSubscription: stream scope, address scope, type filter", () => {
  const mk = (streamId: string, type: LifecycleType): LifecycleEvent => ({
    id: "1:0", seq: 1, sub: 0, eventId: "e", streamId, type, ledger: 1, ledgerClosedAt: "t", payload: {},
  });
  const parties = (id: string) => (id === "1" ? { sender: SENDER_A, recipient: RECIPIENT } : id === "2" ? { sender: SENDER_B, recipient: RECIPIENT } : undefined);
  assert.equal(matchesSubscription(mk("1", "CREATED"), stream("1"), null, parties), true);
  assert.equal(matchesSubscription(mk("2", "CREATED"), stream("1"), null, parties), false);
  assert.equal(matchesSubscription(mk("1", "CREATED"), address(RECIPIENT), null, parties), true);
  assert.equal(matchesSubscription(mk("2", "CREATED"), address(RECIPIENT), null, parties), true);
  assert.equal(matchesSubscription(mk("2", "CREATED"), address(SENDER_A), null, parties), false);
  assert.equal(matchesSubscription(mk("9", "CREATED"), address(RECIPIENT), null, parties), false, "unknown stream has no parties");
  const onlyWithdrawn = new Set<LifecycleType>(["WITHDRAWN"]);
  assert.equal(matchesSubscription(mk("1", "WITHDRAWN"), stream("1"), onlyWithdrawn, parties), true);
  assert.equal(matchesSubscription(mk("1", "CANCELLED"), stream("1"), onlyWithdrawn, parties), false);
});

// ── unit: buffer policy ──────────────────────────────────────────────────────

test("BoundedEventBuffer refuses instead of growing, keeps FIFO order, and compacts", () => {
  const mk = (n: number): LifecycleEvent => ({ id: `${n}:0`, seq: n, sub: 0, eventId: "e", streamId: "1", type: "CREATED", ledger: n, ledgerClosedAt: "t", payload: {} });
  const buf = new BoundedEventBuffer(3);
  assert.equal(buf.push(mk(1)), true);
  assert.equal(buf.push(mk(2)), true);
  assert.equal(buf.push(mk(3)), true);
  assert.equal(buf.push(mk(4)), false, "full: refuses");
  assert.equal(buf.length, 3);
  assert.equal(buf.shift()?.seq, 1);
  assert.equal(buf.push(mk(4)), true, "room again after a shift");
  assert.deepEqual([buf.shift()?.seq, buf.shift()?.seq, buf.shift()?.seq, buf.shift()], [2, 3, 4, undefined]);
  // Long-running churn never exceeds capacity.
  for (let i = 0; i < 1000; i++) {
    assert.equal(buf.push(mk(i)), true);
    assert.equal(buf.shift()?.seq, i);
    assert.ok(buf.length <= 3);
  }
  buf.push(mk(1));
  buf.clear();
  assert.equal(buf.length, 0);
  assert.throws(() => new BoundedEventBuffer(0));
});

// ── unit: parser allowance + plan preparation ────────────────────────────────

test("non-persisted subscription text is rejected by the query parser, same as before", () => {
  assert.throws(() => parseGraphQLQuery("subscription S { streamLifecycle(streamId: \"1\") { id } }"), /only query operations/);
  assert.throws(() => parseGraphQLQuery("mutation M { stream(id: \"1\") { id } }"), /only query operations/);
});

test("subscription parser allows only the explicit subscription form", () => {
  const parsed = parseGraphQLSubscription(PERSISTED_SUBSCRIPTIONS.StreamLifecycle);
  assert.equal(parsed.operation, "subscription");
  assert.equal(parsed.operationName, "StreamLifecycle");
  assert.deepEqual(parsed.variableDefs, { streamId: "ID!", types: "[String!]" });
  assert.throws(() => parseGraphQLSubscription("{ streamLifecycle(streamId: \"1\") { id } }"), /only subscription/);
  assert.throws(() => parseGraphQLSubscription("query Q { stream(id: \"1\") { id } }"), /only subscription/);
  assert.throws(() => parseGraphQLSubscription("mutation M { x { id } }"), /only subscription/);
  assert.throws(() => parseGraphQLSubscription("subscription S { streamLifecycle(streamId: \"1\") { ...F } }"), /fragments/);
  assert.throws(() => parseGraphQLSubscription("subscription S { streamLifecycle(streamId: \"1\") @x { id } }"), /directives/);
  // Queries parse exactly as before (existing persisted queries are untouched).
  assert.equal(parseGraphQLQuery("query Q { stream(id: \"1\") { id } }").operation, "query");
});

test("every persisted subscription fits the depth/complexity limits", () => {
  const checked = validatePersistedSubscriptions();
  assert.deepEqual(checked.map((c) => c.queryId).sort(), Object.keys(PERSISTED_SUBSCRIPTIONS).sort());
  for (const c of checked) assert.ok(c.complexity > 0 && c.depth === 2);
});

test("prepareSubscription validates ids, variables, selections", () => {
  const ok = prepareSubscription("StreamLifecycle", { streamId: "42", types: ["CREATED", "COMPLETED"] });
  assert.deepEqual(ok.scope, stream("42"));
  assert.deepEqual([...(ok.types ?? [])].sort(), ["COMPLETED", "CREATED"]);
  assert.equal(ok.responseKey, "streamLifecycle");
  assert.ok(ok.complexity > 1);
  assert.deepEqual(prepareSubscription("StreamLifecycle", { streamId: 42 }).scope, stream("42"));
  assert.equal(prepareSubscription("StreamLifecycle", { streamId: "1" }).types, null);
  assert.deepEqual(prepareSubscription("AddressLifecycle", { address: RECIPIENT }).scope, address(RECIPIENT));

  const bad = (id: string, vars: Record<string, unknown>, re: RegExp) =>
    assert.throws(() => prepareSubscription(id, vars), (e: unknown) => e instanceof GraphQLExecutionError && e.status === 400 && re.test(e.message));
  bad("Nope", {}, /unknown persisted subscription/);
  bad("GetStream", { id: "1" }, /unknown persisted subscription/);
  bad("constructor", {}, /unknown persisted subscription/);
  bad("StreamLifecycle", {}, /streamId/);
  bad("StreamLifecycle", { streamId: "abc" }, /streamId/);
  bad("StreamLifecycle", { streamId: "-1" }, /streamId/);
  bad("AddressLifecycle", { address: "nope" }, /address/);
  bad("StreamLifecycle", { streamId: "1", types: [] }, /non-empty/);
  bad("StreamLifecycle", { streamId: "1", types: ["BOGUS"] }, /unknown lifecycle type/);
  bad("StreamLifecycle", { streamId: "1", types: "CREATED" }, /non-empty list/);
});

// ── integration: in-process transport against a real store ───────────────────

function seeded(): StreamStore {
  const store = newStore();
  store.ingestPage(
    [created("1", SENDER_A, RECIPIENT), created("2", SENDER_B, RECIPIENT), created("3", SENDER_A, OTHER)],
    "seed",
    1
  );
  return store;
}

test("AC1: subscribing by stream id delivers lifecycle events in ledger order as they are ingested", async () => {
  const store = seeded();
  const hub = new SubscriptionHub(store);
  try {
    const sink = memorySink();
    hub.subscribe({ tenant: "t", scope: stream("1"), types: null }, sink);
    store.ingest(withdrawn("1", 100n));
    store.ingest(toppedUp("1", 2000n));
    store.ingest(withdrawn("2", 5n)); // other stream: must not appear
    store.ingest(cancelled("1"));
    await until(() => sink.events.length === 3);
    await settle();
    assert.deepEqual(sink.events.map((e) => e.type), ["WITHDRAWN", "TOPPED_UP", "CANCELLED"]);
    assert.ok(sink.events.every((e) => e.streamId === "1"));
    const ledgers = sink.events.map((e) => e.ledger);
    assert.deepEqual(ledgers, [...ledgers].sort((a, b) => a - b), "ledger order");
    const ids = sink.events.map((e) => e.id);
    assert.equal(new Set(ids).size, 3, "ids are unique (dedupe key)");
    assert.deepEqual(ids.map((i) => parseCursor(i)!.seq), [...ids.map((i) => parseCursor(i)!.seq)].sort((a, b) => a - b));
    // Events ingested before the subscription are not replayed to a live-only subscriber.
    assert.equal(sink.events.some((e) => e.type === "CREATED"), false);
  } finally {
    hub.close();
    store.close();
  }
});

test("COMPLETED follows the withdrawal that settles the stream, and respects a later top-up", async () => {
  const store = seeded();
  const hub = new SubscriptionHub(store);
  try {
    const sink = memorySink();
    hub.subscribe({ tenant: "t", scope: stream("1"), types: null }, sink);
    store.ingest(withdrawn("1", 1000n)); // deposit is 1000: settles
    await until(() => sink.events.length === 2);
    assert.deepEqual(sink.events.map((e) => e.type), ["WITHDRAWN", "COMPLETED"]);
    assert.equal(sink.events[0].seq, sink.events[1].seq);
    assert.deepEqual(sink.events.map((e) => e.sub), [0, 1]);

    // Stream 2: topped up to 3000, so withdrawing 2000 (the old deposit) does not complete it.
    const sink2 = memorySink();
    hub.subscribe({ tenant: "t", scope: stream("2"), types: null }, sink2);
    store.ingest(toppedUp("2", 3000n));
    store.ingest(withdrawn("2", 2000n));
    store.ingest(withdrawn("2", 3000n));
    await until(() => sink2.events.length === 4);
    assert.deepEqual(sink2.events.map((e) => e.type), ["TOPPED_UP", "WITHDRAWN", "WITHDRAWN", "COMPLETED"]);
  } finally {
    hub.close();
    store.close();
  }
});

test("AC2: address-scoped subscription sees all of that address's streams, filterable by type", async () => {
  const store = seeded();
  const hub = new SubscriptionHub(store);
  try {
    const all = memorySink();
    const onlyWithdrawn = memorySink();
    const sender = memorySink();
    hub.subscribe({ tenant: "t", scope: address(RECIPIENT), types: null }, all);
    hub.subscribe({ tenant: "t", scope: address(RECIPIENT), types: new Set<LifecycleType>(["WITHDRAWN"]) }, onlyWithdrawn);
    hub.subscribe({ tenant: "t", scope: address(SENDER_A), types: null }, sender);
    store.ingest(withdrawn("1", 10n)); // RECIPIENT, SENDER_A
    store.ingest(withdrawn("2", 10n)); // RECIPIENT, SENDER_B
    store.ingest(withdrawn("3", 10n)); // OTHER, SENDER_A
    store.ingest(cancelled("2"));
    store.ingest(created("4", SENDER_B, RECIPIENT)); // a stream created after subscribing
    await until(() => all.events.length === 4);
    await settle();
    assert.deepEqual(all.events.map((e) => `${e.type}:${e.streamId}`), ["WITHDRAWN:1", "WITHDRAWN:2", "CANCELLED:2", "CREATED:4"]);
    assert.deepEqual(onlyWithdrawn.events.map((e) => `${e.type}:${e.streamId}`), ["WITHDRAWN:1", "WITHDRAWN:2"]);
    assert.deepEqual(sender.events.map((e) => `${e.type}:${e.streamId}`), ["WITHDRAWN:1", "WITHDRAWN:3"]);
  } finally {
    hub.close();
    store.close();
  }
});

test("AC3: non-persisted subscription text is rejected over HTTP, like queries", async () => {
  const store = seeded();
  const app = createApp(store);
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  try {
    const adhoc = encodeURIComponent('subscription S { streamLifecycle(streamId: "1") { id } }');
    const a = await getJson(port, `/graphql/subscribe?query=${adhoc}`);
    assert.equal(a.status, 400);
    assert.match(a.data.errors[0].message, /ad-hoc subscription text is not supported/);
    const b = await getJson(port, "/graphql/subscribe?queryId=Nope");
    assert.equal(b.status, 400);
    assert.match(b.data.errors[0].message, /unknown persisted subscription/);
    const c = await getJson(port, "/graphql/subscribe?queryId=GetStream&variables=%7B%22id%22%3A%221%22%7D");
    assert.equal(c.status, 400);
    assert.match(c.data.errors[0].message, /persisted query, not a subscription/);
    const d = await getJson(port, "/graphql/subscribe");
    assert.equal(d.status, 400);
    assert.deepEqual(d.data.persistedSubscriptions.sort(), Object.keys(PERSISTED_SUBSCRIPTIONS).sort());
    // POST /graphql still refuses subscription text and cannot run a subscription id.
    const e = await postJson(port, "/graphql", { query: adhoc });
    assert.equal(e.status, 400);
    const f = await postJson(port, "/graphql", { queryId: "StreamLifecycle", variables: { streamId: "1" } });
    assert.equal(f.status, 400);
    assert.match(f.data.errors[0].message, /unknown persisted query/);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});

test("AC4: a slow consumer is disconnected per policy without affecting others or ingest", async () => {
  const store = seeded();
  const CAP = 5;
  const hub = new SubscriptionHub(store, { maxBufferedEvents: CAP });
  try {
    const slow = memorySink(true);
    const fast = memorySink();
    hub.subscribe({ tenant: "t", scope: stream("1"), types: null }, slow);
    hub.subscribe({ tenant: "t", scope: stream("1"), types: null }, fast);
    const N = CAP + 10;
    for (let i = 1; i <= N; i++) store.ingest(withdrawn("1", BigInt(i))); // ingest never throws or stalls
    await until(() => fast.events.length === N);
    await settle();
    assert.equal(slow.closed, "slow_consumer");
    assert.equal(fast.closed, undefined);
    assert.equal(fast.events.length, N);
    assert.deepEqual(fast.events.map((e) => e.seq), [...fast.events.map((e) => e.seq)].sort((a, b) => a - b));
    const stats = hub.stats();
    assert.equal(stats.slowConsumerDisconnects, 1);
    assert.equal(stats.active, 1);
    assert.ok(stats.peakBufferDepth <= CAP, `peak ${stats.peakBufferDepth} <= ${CAP}`);
    assert.ok(slow.events.length <= 1 + CAP, "a slow subscriber never receives more than it could buffer");
    // The journal is intact: the ingest path was unaffected.
    assert.equal(store.outbox.stats().events, 3 + N);
  } finally {
    hub.close();
    store.close();
  }
});

test("AC5: reconnect with the last seen id resumes without gaps or duplicates", async () => {
  const store = seeded();
  const hub = new SubscriptionHub(store);
  try {
    const first = memorySink();
    const h1 = hub.subscribe({ tenant: "t", scope: stream("1"), types: null }, first);
    store.ingest(withdrawn("1", 1n));
    store.ingest(withdrawn("1", 2n));
    await until(() => first.events.length === 2);
    const lastSeen = first.events[1].id;
    h1.unsubscribe();

    // Events arrive while the client is away (including other streams' noise).
    store.ingest(withdrawn("1", 3n));
    store.ingest(withdrawn("2", 9n));
    store.ingest(toppedUp("1", 5000n));
    store.ingest(cancelled("1"));

    // Let the pump scheduled by the away-time ingests run first, so that the pump
    // scheduled by the next ingest is queued *behind* the resume's catch-up read.
    await settle();
    const second = memorySink();
    hub.subscribe({ tenant: "t", scope: stream("1"), types: null, resumeFrom: parseCursor(lastSeen)! }, second);
    // Ingested after resuming but before catch-up has run: catch-up reads it, the
    // subscriber goes live, and the pending pump must then skip it (exactly once).
    store.ingest(withdrawn("1", 4n));
    await until(() => second.events.length === 4);
    await settle();
    assert.deepEqual(second.events.map((e) => e.type), ["WITHDRAWN", "TOPPED_UP", "CANCELLED", "WITHDRAWN"]);
    const all = [...first.events, ...second.events].map((e) => e.id);
    assert.equal(new Set(all).size, all.length, "no duplicates across the reconnect");
    const seqs = all.map((i) => parseCursor(i)!.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "no reordering across the reconnect");
    // Live events keep flowing after catch-up completes.
    store.ingest(withdrawn("1", 5n));
    await until(() => second.events.length === 5);
  } finally {
    hub.close();
    store.close();
  }
});

test("resume mid-row: a cursor on a settling withdrawal still delivers the derived COMPLETED", async () => {
  const store = seeded();
  const hub = new SubscriptionHub(store);
  try {
    store.ingest(withdrawn("1", 1000n)); // WITHDRAWN 0 + COMPLETED 1
    const sink = memorySink();
    const row = store.outbox.journalForScopeAfterSeq({ streamId: "1", names: ["withdrawn"], afterSeq: 0, limit: 5 })[0];
    hub.subscribe({ tenant: "t", scope: stream("1"), types: null, resumeFrom: { seq: row.seq, sub: 0 } }, sink);
    await until(() => sink.events.length === 1);
    await settle();
    assert.deepEqual(sink.events.map((e) => e.type), ["COMPLETED"]);
    // Resuming from the COMPLETED id delivers nothing further.
    const done = memorySink();
    hub.subscribe({ tenant: "t", scope: stream("1"), types: null, resumeFrom: { seq: row.seq, sub: 1 } }, done);
    await settle();
    assert.deepEqual(done.events, []);
    // Type filters apply to resumed events too.
    const filtered = memorySink();
    hub.subscribe({ tenant: "t", scope: stream("1"), types: new Set<LifecycleType>(["COMPLETED"]), resumeFrom: { seq: 0, sub: 0 } }, filtered);
    await until(() => filtered.events.length === 1);
    assert.equal(filtered.events[0].type, "COMPLETED");
  } finally {
    hub.close();
    store.close();
  }
});

test("a resume cursor ahead of the journal is rejected, not silently skipped", () => {
  const store = seeded();
  const hub = new SubscriptionHub(store);
  try {
    assert.throws(
      () => hub.subscribe({ tenant: "t", scope: stream("1"), types: null, resumeFrom: { seq: 9999, sub: 0 } }, memorySink()),
      InvalidResumeCursorError
    );
    assert.equal(hub.stats().active, 0);
  } finally {
    hub.close();
    store.close();
  }
});

test("edge: subscribing to a nonexistent stream or address is an open, empty subscription", async () => {
  const store = seeded();
  const hub = new SubscriptionHub(store);
  try {
    const noStream = memorySink();
    const noAddress = memorySink();
    hub.subscribe({ tenant: "t", scope: stream("999"), types: null }, noStream);
    hub.subscribe({ tenant: "t", scope: address("G" + "Z".repeat(55)), types: null }, noAddress);
    store.ingest(withdrawn("1", 1n));
    await settle();
    assert.deepEqual([noStream.events, noAddress.events, noStream.closed, noAddress.closed], [[], [], undefined, undefined]);
    // It becomes live the moment the stream/address first appears.
    store.ingest(created("999", "G" + "Z".repeat(55), OTHER));
    await until(() => noStream.events.length === 1 && noAddress.events.length === 1);
    assert.equal(noStream.events[0].type, "CREATED");
    // With resume, a nonexistent stream replays nothing and goes live cleanly.
    const resumed = memorySink();
    hub.subscribe({ tenant: "t", scope: stream("12345"), types: null, resumeFrom: { seq: 0, sub: 0 } }, resumed);
    await settle();
    assert.deepEqual(resumed.events, []);
    assert.equal(resumed.closed, undefined);
  } finally {
    hub.close();
    store.close();
  }
});

test("edge: event burst / backfill keeps buffering bounded and delivers everything in order", async () => {
  const store = newStore();
  store.ingest(created("1", SENDER_A, RECIPIENT, 10_000_000n));
  const N = 1200;
  const batch: DecodedEvent[] = [];
  for (let i = 1; i <= N; i++) batch.push(withdrawn("1", BigInt(i)));
  store.ingestPage(batch, "burst", 2);
  const CAP = 20;
  const hub = new SubscriptionHub(store, { maxBufferedEvents: CAP, pageSize: 50 });
  try {
    // Catch-up over a large backlog with a transport that accepts one event per drain.
    const sink = memorySink(true);
    hub.subscribe({ tenant: "t", scope: stream("1"), types: null, resumeFrom: { seq: 0, sub: 0 } }, sink);
    await settle();
    let guard = 0;
    while (sink.events.length < N + 1 && guard++ < 20_000) sink.pull();
    assert.equal(sink.events.length, N + 1, "CREATED + every withdrawal");
    assert.equal(sink.closed, undefined, "catch-up paces itself; it never disconnects a consumer");
    const seqs = sink.events.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
    assert.equal(new Set(sink.events.map((e) => e.id)).size, N + 1);
    assert.ok(hub.stats().peakBufferDepth <= CAP, `peak ${hub.stats().peakBufferDepth} <= ${CAP}`);

    // Live burst larger than the buffer: bounded, and only the stalled subscriber is dropped.
    const stalled = memorySink(true);
    hub.subscribe({ tenant: "t", scope: stream("1"), types: null }, stalled);
    const live: DecodedEvent[] = [];
    for (let i = N + 1; i <= N + 500; i++) live.push(withdrawn("1", BigInt(i)));
    store.ingestPage(live, "burst2", 3);
    await settle();
    assert.equal(stalled.closed, "slow_consumer");
    assert.ok(hub.stats().peakBufferDepth <= CAP);
  } finally {
    hub.close();
    store.close();
  }
});

test("edge: tenant cap exceeded gives a clear error and leaves existing subscriptions unaffected", async () => {
  const store = seeded();
  const hub = new SubscriptionHub(store, { maxSubscriptionsPerTenant: 2 });
  try {
    const a = memorySink();
    const b = memorySink();
    const h1 = hub.subscribe({ tenant: "acme", scope: stream("1"), types: null }, a);
    hub.subscribe({ tenant: "acme", scope: stream("1"), types: null }, b);
    assert.throws(
      () => hub.subscribe({ tenant: "acme", scope: stream("1"), types: null }, memorySink()),
      (e: unknown) => e instanceof SubscriptionLimitError && e.status === 429 && /limit 2/.test(e.message) && e.code === "subscription_cap_exceeded"
    );
    // Another tenant has its own allowance.
    hub.subscribe({ tenant: "globex", scope: stream("1"), types: null }, memorySink());
    store.ingest(withdrawn("1", 1n));
    await until(() => a.events.length === 1 && b.events.length === 1);
    assert.equal(a.closed, undefined);
    assert.deepEqual(hub.stats().byTenant, { acme: 2, globex: 1 });
    // Closing one frees a slot.
    h1.unsubscribe();
    hub.subscribe({ tenant: "acme", scope: stream("1"), types: null }, memorySink());
    assert.equal(hub.stats().byTenant.acme, 2);
  } finally {
    hub.close();
    store.close();
  }
});

test("edge: server shutdown closes every subscriber cleanly and detaches from the store", async () => {
  const store = seeded();
  const hub = new SubscriptionHub(store);
  const a = memorySink();
  const b = memorySink(true);
  hub.subscribe({ tenant: "t", scope: stream("1"), types: null }, a);
  hub.subscribe({ tenant: "u", scope: address(RECIPIENT), types: null }, b);
  hub.close();
  assert.equal(a.closed, "server_shutdown");
  assert.equal(b.closed, "server_shutdown");
  assert.equal(hub.stats().active, 0);
  assert.equal(store.listenerCount("event"), 0, "no listener left on the store");
  store.ingest(withdrawn("1", 1n));
  await settle();
  assert.deepEqual(a.events, []);
  assert.throws(() => hub.subscribe({ tenant: "t", scope: stream("1"), types: null }, memorySink()), /shutting down/);
  hub.close(); // idempotent
  store.close();
});

test("a throwing transport cannot take down ingest or other subscribers", async () => {
  const store = seeded();
  const hub = new SubscriptionHub(store);
  try {
    const bad: SubscriberSink = {
      send() { throw new Error("socket exploded"); },
      onDrain() {},
      close() { throw new Error("close exploded"); },
    };
    const good = memorySink();
    hub.subscribe({ tenant: "t", scope: stream("1"), types: null }, bad);
    hub.subscribe({ tenant: "t", scope: stream("1"), types: null }, good);
    store.ingest(withdrawn("1", 1n));
    store.ingest(withdrawn("1", 2n));
    await until(() => good.events.length === 2);
    assert.equal(hub.stats().active, 1, "the broken subscriber is dropped");
  } finally {
    hub.close();
    store.close();
  }
});

// ── integration: HTTP / SSE transport ────────────────────────────────────────

interface JsonResult { status: number; headers: http.IncomingHttpHeaders; data: any }
function getJson(port: number, path: string, headers: Record<string, string> = {}): Promise<JsonResult> {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path, headers }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => {
        let data: any = text;
        try { data = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, data });
      });
    }).on("error", reject);
  });
}
function postJson(port: number, path: string, body: unknown): Promise<JsonResult> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      { host: "127.0.0.1", port, path, method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } },
      (res) => {
        let text = "";
        res.on("data", (c) => { text += c; });
        res.on("end", () => {
          let data: any = text;
          try { data = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode ?? 0, headers: res.headers, data });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

interface SseClient {
  status: number;
  headers: http.IncomingHttpHeaders;
  text(): string;
  ended(): boolean;
  nextFrames(): Array<{ id?: string; event?: string; data?: any }>;
  destroy(): void;
}
function openSse(port: number, path: string, headers: Record<string, string> = {}): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, headers: { Accept: "text/event-stream", ...headers } }, (res) => {
      let buf = "";
      let ended = false;
      res.setEncoding("utf8");
      res.on("data", (c) => { buf += c; });
      res.on("end", () => { ended = true; });
      res.on("close", () => { ended = true; });
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        text: () => buf,
        ended: () => ended,
        nextFrames: () =>
          buf
            .split("\n\n")
            .filter((block) => /^(id|event|data):/m.test(block))
            .map((block) => {
              const frame: { id?: string; event?: string; data?: any } = {};
              for (const line of block.split("\n")) {
                if (line.startsWith("id: ")) frame.id = line.slice(4);
                else if (line.startsWith("event: ")) frame.event = line.slice(7);
                else if (line.startsWith("data: ")) frame.data = JSON.parse(line.slice(6));
              }
              return frame;
            }),
        destroy: () => req.destroy(),
      });
    });
    req.on("error", reject);
  });
}

async function withApp<T>(store: StreamStore, graphqlOptions: any, fn: (port: number, app: ReturnType<typeof createApp>, server: http.Server) => Promise<T>): Promise<T> {
  const app = createApp(store, undefined, undefined, undefined, undefined, undefined, undefined, graphqlOptions);
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  try {
    return await fn(port, app, server);
  } finally {
    (app.locals.graphqlSubscriptionHub as SubscriptionHub | undefined)?.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}
const subPath = (queryId: string, variables: Record<string, unknown>, extra = "") =>
  `/graphql/subscribe?queryId=${queryId}&variables=${encodeURIComponent(JSON.stringify(variables))}${extra}`;

test("SSE: headers, greeting, heartbeat, projected `next` frames with id, field selection", async () => {
  const store = seeded();
  try {
    await withApp(store, { subscriptions: { heartbeatMs: 20 } }, async (port) => {
      const client = await openSse(port, subPath("StreamLifecycle", { streamId: "1" }));
      assert.equal(client.status, 200);
      assert.match(String(client.headers["content-type"]), /text\/event-stream/);
      await until(() => client.text().includes(": ok"));
      await until(() => client.text().includes(": ping"), 2000);
      store.ingest(withdrawn("1", 7n));
      await until(() => client.nextFrames().length === 1);
      const [frame] = client.nextFrames();
      assert.equal(frame.event, "next");
      assert.match(frame.id!, /^\d+:0$/);
      const node = frame.data.data.streamLifecycle;
      assert.equal(node.id, frame.id);
      assert.equal(node.type, "WITHDRAWN");
      assert.equal(node.streamId, "1");
      assert.equal(typeof node.seq, "number");
      assert.equal(JSON.parse(node.payload).withdrawn_total, "7");
      client.destroy();
    });
  } finally {
    store.close();
  }
});

test("SSE: Last-Event-ID (header or query) resumes; bad or future ids are 400", async () => {
  const store = seeded();
  try {
    await withApp(store, undefined, async (port) => {
      const live = await openSse(port, subPath("StreamLifecycle", { streamId: "1" }));
      await until(() => live.text().includes(": ok"));
      store.ingest(withdrawn("1", 1n));
      store.ingest(withdrawn("1", 2n));
      await until(() => live.nextFrames().length === 2);
      const lastId = live.nextFrames()[1].id!;
      live.destroy();
      store.ingest(withdrawn("1", 3n));
      store.ingest(cancelled("1"));

      const viaHeader = await openSse(port, subPath("StreamLifecycle", { streamId: "1" }), { "Last-Event-ID": lastId });
      await until(() => viaHeader.nextFrames().length === 2);
      assert.deepEqual(viaHeader.nextFrames().map((f) => f.data.data.streamLifecycle.type), ["WITHDRAWN", "CANCELLED"]);
      viaHeader.destroy();

      const viaQuery = await openSse(port, subPath("StreamLifecycle", { streamId: "1" }, `&lastEventId=${encodeURIComponent(lastId)}`));
      await until(() => viaQuery.nextFrames().length === 2);
      viaQuery.destroy();

      const bad = await getJson(port, subPath("StreamLifecycle", { streamId: "1" }), { "Last-Event-ID": "garbage" });
      assert.equal(bad.status, 400);
      assert.equal(bad.data.errors[0].extensions.code, "invalid_resume_cursor");
      const future = await getJson(port, subPath("StreamLifecycle", { streamId: "1" }), { "Last-Event-ID": "99999:0" });
      assert.equal(future.status, 400);
      assert.match(future.data.errors[0].message, /ahead of the journal/);
    });
  } finally {
    store.close();
  }
});

test("SSE: address scope + type filter over HTTP; invalid variables are 400; nonexistent stream is an open stream", async () => {
  const store = seeded();
  try {
    await withApp(store, undefined, async (port) => {
      const client = await openSse(port, subPath("AddressLifecycle", { address: RECIPIENT, types: ["CANCELLED"] }));
      assert.equal(client.status, 200);
      await until(() => client.text().includes(": ok"));
      store.ingest(withdrawn("1", 1n));
      store.ingest(cancelled("2"));
      await until(() => client.nextFrames().length === 1);
      assert.equal(client.nextFrames()[0].data.data.addressLifecycle.streamId, "2");
      client.destroy();

      assert.equal((await getJson(port, subPath("StreamLifecycle", { streamId: "abc" }))).status, 400);
      assert.equal((await getJson(port, subPath("AddressLifecycle", { address: "bad" }))).status, 400);
      assert.equal((await getJson(port, subPath("StreamLifecycle", { streamId: "1", types: ["NOPE"] }))).status, 400);
      assert.equal((await getJson(port, "/graphql/subscribe?queryId=StreamLifecycle&variables=%5B%5D")).status, 400);
      assert.equal((await getJson(port, "/graphql/subscribe?queryId=StreamLifecycle&variables=%7Bnot-json")).status, 400);

      const ghost = await openSse(port, subPath("StreamLifecycle", { streamId: "424242" }));
      assert.equal(ghost.status, 200);
      await until(() => ghost.text().includes(": ok"));
      await settle();
      assert.deepEqual(ghost.nextFrames(), []);
      ghost.destroy();
    });
  } finally {
    store.close();
  }
});

test("SSE: per-tenant cap returns 429 with a clear error; existing subscription keeps receiving", async () => {
  const store = seeded();
  try {
    await withApp(store, { subscriptions: { maxSubscriptionsPerTenant: 1 } }, async (port) => {
      const first = await openSse(port, subPath("StreamLifecycle", { streamId: "1" }, "&tenant=acme"));
      await until(() => first.text().includes(": ok"));
      const second = await getJson(port, subPath("StreamLifecycle", { streamId: "1" }, "&tenant=acme"));
      assert.equal(second.status, 429);
      assert.equal(second.data.errors[0].extensions.code, "subscription_cap_exceeded");
      assert.match(second.data.errors[0].message, /acme/);
      const otherTenant = await openSse(port, subPath("StreamLifecycle", { streamId: "1" }, "&tenant=globex"));
      assert.equal(otherTenant.status, 200);
      store.ingest(withdrawn("1", 1n));
      await until(() => first.nextFrames().length === 1);
      first.destroy();
      otherTenant.destroy();
    });
  } finally {
    store.close();
  }
});

test("setup cost is charged once from the shared per-tenant budget; delivered events are free", async () => {
  const store = seeded();
  try {
    const limiter = new PerTenantRateLimiter(25, 0.001);
    await withApp(store, { rateLimiter: limiter }, async (port) => {
      const cost = prepareSubscription("StreamLifecycle", { streamId: "1" }).complexity;
      assert.ok(cost > 0 && cost * 3 > 25 && cost * 2 <= 25, `fixture assumes cost ${cost} fits twice, not thrice`);
      const a = await openSse(port, subPath("StreamLifecycle", { streamId: "1" }));
      await until(() => a.text().includes(": ok"));
      const afterSetup = limiter.tokensFor("default");
      assert.ok(Math.abs(afterSetup - (25 - cost)) < 0.5);
      for (let i = 1; i <= 30; i++) store.ingest(withdrawn("1", BigInt(i)));
      await until(() => a.nextFrames().length === 30);
      assert.ok(Math.abs(limiter.tokensFor("default") - afterSetup) < 0.5, "30 delivered events cost nothing more");
      const b = await openSse(port, subPath("StreamLifecycle", { streamId: "1" }));
      assert.equal(b.status, 200);
      const c = await getJson(port, subPath("StreamLifecycle", { streamId: "1" }));
      assert.equal(c.status, 429);
      assert.ok(Number(c.headers["retry-after"]) >= 1);
      assert.equal(c.data.errors[0].extensions.code, "rate_limited");
      a.destroy();
      b.destroy();
    });
  } finally {
    store.close();
  }
});

test("a refused request (cap) does not spend the rate budget", async () => {
  const store = seeded();
  try {
    const limiter = new PerTenantRateLimiter(1000, 0.001);
    await withApp(store, { rateLimiter: limiter, subscriptions: { maxSubscriptionsPerTenant: 1 } }, async (port) => {
      const a = await openSse(port, subPath("StreamLifecycle", { streamId: "1" }));
      await until(() => a.text().includes(": ok"));
      const before = limiter.tokensFor("default");
      assert.equal((await getJson(port, subPath("StreamLifecycle", { streamId: "1" }))).status, 429);
      assert.equal((await getJson(port, subPath("StreamLifecycle", { streamId: "abc" }))).status, 400);
      assert.ok(Math.abs(limiter.tokensFor("default") - before) < 0.5);
      a.destroy();
    });
  } finally {
    store.close();
  }
});

test("SSE: server shutdown ends streams with a close frame and leaves no hanging sockets", async () => {
  const store = seeded();
  const app = createApp(store);
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  const hub = app.locals.graphqlSubscriptionHub as SubscriptionHub;
  try {
    const client = await openSse(port, subPath("StreamLifecycle", { streamId: "1" }));
    await until(() => client.text().includes(": ok"));
    store.ingest(withdrawn("1", 1n));
    await until(() => client.nextFrames().length === 1);
    assert.equal(hub.stats().active, 1);

    // Clean shutdown, with no closeAllConnections() fallback: the client sees a
    // `close` frame, its stream ends, and server.close() completes by itself.
    hub.close();
    await until(() => client.ended());
    const frames = client.nextFrames();
    const last = frames[frames.length - 1];
    assert.equal(last.event, "close");
    assert.deepEqual(last.data, { reason: "server_shutdown", reconnect: true });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("server.close() hung: sockets still open")), 3000);
      server.close(() => { clearTimeout(t); resolve(); });
    });
  } finally {
    server.closeAllConnections();
    store.close();
  }
});

test("API-key scope: /graphql/subscribe requires streams:read, like /graphql", () => {
  assert.equal(requiredScope("GET", "/graphql/subscribe"), "streams:read");
  assert.equal(requiredScope("GET", "/GraphQL/Subscribe/"), "streams:read");
  assert.equal(requiredScope("POST", "/graphql"), "streams:read");
  assert.equal(requiredScope("GET", "/graphql/schema"), null);
});
