/**
 * Ingest chaos fixtures (#893): duplicate, out-of-order and gap deliveries must
 * converge to the state a clean in-order ingest reaches.
 *
 * Data lives in `fixtures/chaos/` (see its README): `lifecycles.json` is the
 * baseline corpus, `scenarios.json` declares the orderings and their seeds.
 * Everything here is deterministic — seeded PRNG, synthetic timestamps derived
 * from the ledger number, in-memory SQLite, no network.
 *
 * Oracle: `snapshot()` — streams, event journal, outbox intents and the resume
 * watermark. Delivery-dependent columns (ledger cursor, trace ids, ingest time)
 * are deliberately excluded.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { StreamStore } from "../store.js";
import type { RateBudgetSnapshot } from "../rpc-manager.js";
import type { DecodedEvent, EventValue, RpcEvent } from "../types.js";
import { IngestPipeline, type EventSource, type EventsPage } from "./pipeline.js";
import type { IngestSequencer } from "./sequencer.js";

// ── Fixtures ──────────────────────────────────────────────────────────────────

interface CorpusEvent { id: string; streamId: string; name: string; data: Record<string, EventValue> }
interface Corpus {
  contractId: string;
  firstLedger: number;
  tip: number;
  ledgers: Array<{ ledger: number; events: CorpusEvent[] }>;
}
interface Ordering {
  id: string;
  kind: "duplicate-adjacent" | "replay-pass" | "reverse-windows" | "reverse-all" | "shuffle" | "shuffle-duplicate";
  seed?: number;
  window?: number;
  batchSize: number;
}
interface Scenarios {
  orderings: Ordering[];
  gap: { from: number; to: number; fillSeed: number; fillBatchSize: number };
}

// The compiled test lives at indexer/dist/ingest/, so the package root is two up.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const load = <T>(file: string): T => JSON.parse(readFileSync(path.join(ROOT, "fixtures/chaos", file), "utf8")) as T;
const corpus = load<Corpus>("lifecycles.json");
const scenarios = load<Scenarios>("scenarios.json");

const EPOCH_MS = 1_700_000_000_000; // fixed: no wall-clock dependence

interface Fx { ledger: number; event: CorpusEvent }
const BASELINE: Fx[] = corpus.ledgers.flatMap((l) => l.events.map((event) => ({ ledger: l.ledger, event })));
const N = BASELINE.length;
const closedAt = (ledger: number): string => new Date(EPOCH_MS + ledger * 5_000).toISOString();

function decoded({ ledger, event }: Fx): DecodedEvent {
  return {
    id: event.id,
    pagingToken: event.id,
    ledger,
    ledgerClosedAt: closedAt(ledger),
    contractId: corpus.contractId,
    name: event.name,
    streamId: event.streamId,
    data: structuredClone(event.data),
  };
}

// ── Seeded orderings ──────────────────────────────────────────────────────────

/** mulberry32: tiny, well-known, fully deterministic. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  const rand = prng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The delivery sequence an ordering produces from an in-order list. */
function arrange(o: Ordering, inOrder: readonly Fx[]): Fx[] {
  switch (o.kind) {
    case "duplicate-adjacent": return inOrder.flatMap((e) => [e, e]);
    case "replay-pass": return [...inOrder, ...inOrder];
    case "reverse-windows": return chunk(inOrder, o.window!).flatMap((w) => w.reverse());
    case "reverse-all": return [...inOrder].reverse();
    case "shuffle": return shuffled(inOrder, o.seed!);
    case "shuffle-duplicate": return shuffled([...inOrder, ...inOrder], o.seed!);
  }
}

// ── Oracle ────────────────────────────────────────────────────────────────────

function all<T>(store: StreamStore, sql: string): T[] {
  return store.db.prepare(sql).all() as T[];
}

function snapshot(store: StreamStore) {
  return {
    streams: all<Record<string, unknown>>(store, "SELECT * FROM streams ORDER BY stream_id"),
    events: all<Record<string, unknown>>(store, "SELECT id, stream_id, name, ledger, ledger_closed_at, payload FROM events ORDER BY ledger, id"),
    outbox: all<Record<string, unknown>>(store, "SELECT event_id, stream_id, name, ledger, payload FROM outbox_events ORDER BY event_id"),
    watermark: store.getState("ingest_ledger") ?? null,
  };
}

function counts(store: StreamStore) {
  const n = (t: string) => (store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  return { streams: n("streams"), events: n("events"), outbox: n("outbox_events") };
}

/** Delivers `seq` to the store in `batchSize` pages; returns summed summaries. */
function deliver(store: StreamStore, seq: readonly Fx[], batchSize: number) {
  const total = { seen: 0, inserted: 0, duplicates: 0 };
  for (const page of chunk(seq, batchSize)) {
    const s = store.ingestPage(page.map(decoded), undefined, Math.max(...page.map((p) => p.ledger)));
    total.seen += s.seen;
    total.inserted += s.inserted;
    total.duplicates += s.duplicates;
  }
  return total;
}

function cleanStore(): StreamStore {
  const store = new StreamStore(":memory:");
  deliver(store, BASELINE, 3);
  return store;
}

// ── Pipeline harness (hostile source) ─────────────────────────────────────────

const BUDGET: RateBudgetSnapshot = {
  maxRps: 40, burstCapacity: 80, availableTokens: 1_000, observedLatencyMs: 200, healthyEndpoints: 2, hedgedReads: false,
};
const WINDOW = 10;

/**
 * Serves the corpus through `getEvents`. `shape` rewrites the events inside each
 * window-aligned bucket (duplicate, reverse, shuffle) while buckets stay in
 * ledger order: the pipeline's "read past the window" proof requires events
 * beyond a window to follow those inside it, so hostile order is applied within
 * a window, which is where parallel fetch + retries actually reorder.
 */
class ChaosRpc implements EventSource {
  constructor(public tip: number, private readonly shape: (bucket: RpcEvent[], index: number) => RpcEvent[] = (b) => b) {}
  private readonly rpc: RpcEvent[] = BASELINE.map(({ ledger, event }) => ({
    id: event.id, ledger, ledgerClosedAt: closedAt(ledger), contractId: corpus.contractId,
    topic: [event.name, event.streamId], value: event.data,
  }));
  async getLatestLedger() { return { sequence: this.tip }; }
  async getEvents(params: Record<string, unknown>): Promise<EventsPage> {
    assert.equal(params.cursor, undefined, "corpus fits in one page; a cursor means the harness is wrong");
    const from = Number(params.startLedger);
    const visible = this.rpc.filter((e) => e.ledger >= from && e.ledger <= this.tip);
    const buckets = new Map<number, RpcEvent[]>();
    for (const e of visible) {
      const b = Math.floor((e.ledger - corpus.firstLedger) / WINDOW);
      buckets.set(b, [...(buckets.get(b) ?? []), e]);
    }
    const events = [...buckets.keys()].sort((a, b) => a - b).flatMap((b) => this.shape(buckets.get(b)!, b));
    return { events, cursor: "", latestLedger: this.tip };
  }
  getRateBudget(): RateBudgetSnapshot { return BUDGET; }
}

function decodeRpc(e: RpcEvent): DecodedEvent {
  const [name, streamId] = e.topic as string[];
  return {
    id: e.id, pagingToken: e.id, ledger: e.ledger, ledgerClosedAt: e.ledgerClosedAt, contractId: e.contractId,
    name, streamId, data: e.value as Record<string, EventValue>,
  };
}

function pipelineOver(source: ChaosRpc, store = new StreamStore(":memory:")) {
  const pipeline = new IngestPipeline({
    source, sink: store, decode: decodeRpc, filters: [], initialLedger: corpus.firstLedger,
    pageLimit: 1_000, windowLedgers: WINDOW, maxWindowLedgers: WINDOW, maxWindowsPerTick: 200, maxInFlight: 4,
    sleep: async () => undefined, now: () => 0,
  });
  return { store, pipeline, source };
}

async function runToTip(h: { pipeline: IngestPipeline }) {
  const sum = { inserted: 0, duplicates: 0 };
  for (let i = 0; i < 20; i++) {
    const r = await h.pipeline.runTick();
    assert.equal(r.ok, true, r.error);
    sum.inserted += r.eventsInserted;
    sum.duplicates += r.duplicates;
    if (r.caughtUp) return sum;
  }
  throw new Error("pipeline did not catch up");
}

/** The sequencer is private; the pipeline has no backfill entry point yet. */
function sequencerOf(p: IngestPipeline): IngestSequencer {
  return (p as unknown as { sequencer: IngestSequencer }).sequencer;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("chaos fixtures: corpus sanity", () => {
  it("is small, synthetic and ordered", () => {
    assert.equal(N, 14);
    for (const f of BASELINE.filter((x) => x.event.name === "stream_created")) {
      assert.match(String(f.event.data.sender), /^GSENDER\d$/, "placeholder address, not a real account");
      assert.match(String(f.event.data.recipient), /^GRECIPIENT\d$/);
    }
    const ids = BASELINE.map((f) => f.event.id);
    assert.deepEqual(ids, [...ids].sort(), "ids sort in delivery order");
    assert.equal(new Set(ids).size, N, "ids are unique");
  });

  it("baseline ingest yields the expected clean state", () => {
    const store = cleanStore();
    assert.deepEqual(counts(store), { streams: 4, events: N, outbox: N });
    assert.equal(store.getStream("1")?.status, "cancelled");
    assert.equal(store.getStream("1")?.withdrawn, "5000000", "2000000 withdrawn + 3000000 cancel payout");
    assert.equal(store.getStream("3")?.status, "active", "paused then resumed");
    store.close();
  });
});

describe("chaos fixtures: store converges under every ordering", () => {
  const baseline = snapshot(cleanStore());

  for (const ordering of scenarios.orderings) {
    it(`${ordering.id}: state-identical to in-order ingest, no duplicate rows`, () => {
      const seq = arrange(ordering, BASELINE);
      const store = new StreamStore(":memory:");
      const total = deliver(store, seq, ordering.batchSize);

      assert.deepEqual(snapshot(store), baseline);
      assert.deepEqual(counts(store), { streams: 4, events: N, outbox: N }, "no duplicate streams, events or outbox entries");
      assert.equal(total.inserted, N, "each event journalled exactly once");
      assert.equal(total.duplicates, seq.length - N, "every redelivery recognised");
      store.close();
    });
  }
});

describe("chaos fixtures: stream lifecycle out of order", () => {
  const baseline = snapshot(cleanStore());
  const stream1 = BASELINE.filter((f) => f.event.streamId === "1");

  it("cancel before create: no phantom stream until the create lands, then converges", () => {
    const store = new StreamStore(":memory:");
    // cancel, top-up, withdraw — the create is last to arrive.
    for (const f of [...stream1].reverse().slice(0, 3)) {
      store.ingestPage([decoded(f)], undefined, f.ledger);
      assert.equal(store.getStream("1"), undefined, `no partial row after ${f.event.name}`);
      assert.equal(counts(store).streams, 0);
    }
    assert.equal(counts(store).events, 3, "the waiting events are still journalled");

    store.ingestPage([decoded(stream1[0])], undefined, 100);
    // Compare only stream 1's slice of the oracle.
    const only1 = (s: ReturnType<typeof snapshot>) => ({
      streams: s.streams.filter((r) => r.stream_id === "1"),
      events: s.events.filter((r) => r.stream_id === "1"),
      outbox: s.outbox.filter((r) => r.stream_id === "1"),
    });
    const got = snapshot(store);
    assert.deepEqual(only1(got), only1(baseline));
    assert.equal(store.getStream("1")?.status, "cancelled");
    store.close();
  });
});

describe("chaos fixtures: corrupt duplicate (same id, mutated payload)", () => {
  // Documented behaviour: the journal is keyed by event id and first delivery
  // wins. A later delivery with the same id is rejected as a duplicate — its
  // payload is NOT applied, journalled or enqueued — and shows up only in the
  // `duplicates` count. There is no separate "corrupt" flag.
  it("keeps the original and counts the mutant as a duplicate", () => {
    const baseline = snapshot(cleanStore());
    const store = cleanStore();
    const withdrawn = BASELINE.find((f) => f.event.name === "withdrawn" && f.event.streamId === "1")!;
    const mutant: Fx = { ledger: withdrawn.ledger, event: { ...withdrawn.event, data: { withdrawn_total: "999999999" } } };
    const create = BASELINE[0];
    const mutantCreate: Fx = { ledger: create.ledger, event: { ...create.event, data: { ...create.event.data, deposit: "1" } } };

    const summary = store.ingestPage([decoded(mutant), decoded(mutantCreate)], undefined, 160);
    assert.equal(summary.inserted, 0);
    assert.equal(summary.duplicates, 2);
    assert.deepEqual(snapshot(store), baseline, "original payloads kept everywhere");
    store.close();
  });
});

describe("chaos fixtures: re-delivery behind the checkpoint", () => {
  it("a ledger re-delivered after the watermark advanced past it is ignored idempotently", async () => {
    const h = pipelineOver(new ChaosRpc(corpus.tip));
    await runToTip(h);
    const before = snapshot(h.store);
    assert.equal(before.watermark, String(corpus.tip));

    const stale = BASELINE.filter((f) => f.ledger <= 110);
    const s = h.store.ingestPage(stale.map(decoded), undefined, corpus.tip);
    assert.equal(s.inserted, 0);
    assert.equal(s.duplicates, stale.length);
    assert.deepEqual(snapshot(h.store), before, "state, outbox and watermark untouched");
    h.store.close();
  });
});

describe("chaos fixtures: hostile source through the real pipeline", () => {
  const dupAll = (b: RpcEvent[]) => b.flatMap((e) => [e, e]);
  const reverse = (b: RpcEvent[]) => [...b].reverse();
  const shuffleBucket = (seed: number) => (b: RpcEvent[], i: number) => shuffled(b, seed + i);
  const cases: Array<[string, (b: RpcEvent[], i: number) => RpcEvent[]]> = [
    ["duplicate-all within each window", dupAll],
    ["reversed within each window", reverse],
    ["shuffled within each window (seed 11)", shuffleBucket(11)],
    ["shuffled + duplicated within each window (seed 23)", (b, i) => shuffled(dupAll(b), 23 + i)],
  ];

  it("clean baseline reaches the tip", async () => {
    const h = pipelineOver(new ChaosRpc(corpus.tip));
    const sum = await runToTip(h);
    assert.equal(sum.inserted, N);
    assert.equal(sum.duplicates, 0);
    assert.equal(h.pipeline.metrics().gapLedgers, 0);
    h.store.close();
  });

  for (const [name, shape] of cases) {
    it(`${name}: watermark and state match the clean run`, async () => {
      const clean = pipelineOver(new ChaosRpc(corpus.tip));
      await runToTip(clean);
      const hostile = pipelineOver(new ChaosRpc(corpus.tip, shape));
      const sum = await runToTip(hostile);

      assert.deepEqual(snapshot(hostile.store), snapshot(clean.store));
      assert.equal(sum.inserted, N, "nothing lost to hostile order");
      assert.deepEqual(counts(hostile.store), { streams: 4, events: N, outbox: N });
      assert.equal(hostile.pipeline.metrics().activeGaps, 0);
      assert.equal(hostile.pipeline.metrics().gapLedgers, 0);
      clean.store.close();
      hostile.store.close();
    });
  }
});

describe("chaos fixtures: ledger gaps", () => {
  const { from, to, fillSeed, fillBatchSize } = scenarios.gap;
  const inGap = (f: Fx) => f.ledger >= from && f.ledger <= to;
  const GAP_EVENTS = BASELINE.filter(inGap);

  /** Ingest up to `from-1`, then resume past the gap, as a retention trim does. */
  async function openGap() {
    const h = pipelineOver(new ChaosRpc(from - 1));
    await runToTip(h);
    h.store.setState("ingest_ledger", String(to));
    h.source.tip = corpus.tip;
    await runToTip(h);
    return h;
  }

  it("gap-then-fill: gap visible while open, cleared after fill, state equals clean run", async () => {
    const clean = pipelineOver(new ChaosRpc(corpus.tip));
    await runToTip(clean);

    const h = await openGap();
    const m = h.pipeline.metrics();
    assert.equal(m.gapWindows, 1);
    assert.equal(m.gapLedgers, to - from + 1);
    assert.equal(m.activeGaps, 1, "gap is open");
    const [gap] = sequencerOf(h.pipeline).activeGaps;
    assert.deepEqual({ from: gap.from, to: gap.to, size: gap.size }, { from, to, size: to - from + 1 });
    assert.notDeepEqual(snapshot(h.store), snapshot(clean.store), "state is genuinely incomplete while the gap is open");

    // The gap fills late, in hostile order.
    const total = deliver(h.store, shuffled(GAP_EVENTS, fillSeed), fillBatchSize);
    assert.equal(total.inserted, GAP_EVENTS.length);
    sequencerOf(h.pipeline).backfillWindow({ from, to });

    assert.equal(h.pipeline.metrics().activeGaps, 0, "gap cleared after fill");
    assert.equal(sequencerOf(h.pipeline).activeGaps.length, 0);
    assert.equal(h.pipeline.metrics().gapLedgers, to - from + 1, "cumulative counter keeps the history");
    assert.deepEqual(snapshot(h.store), snapshot(clean.store));
    assert.deepEqual(counts(h.store), { streams: 4, events: N, outbox: N });
    clean.store.close();
    h.store.close();
  });

  it("gap-never-fills: explicit gap state, no partial phantom streams", async () => {
    const h = await openGap();

    const [gap] = sequencerOf(h.pipeline).activeGaps;
    assert.equal(h.pipeline.metrics().activeGaps, 1);
    assert.deepEqual([gap.from, gap.to], [from, to]);

    // Stream 2's create sits in the gap but its ledger-136 withdraw was ingested.
    const journalled = all<{ id: string }>(h.store, "SELECT id FROM events").map((r) => r.id).sort();
    const expected = BASELINE.filter((f) => !inGap(f)).map((f) => f.event.id).sort();
    assert.deepEqual(journalled, expected, "events past the gap are journalled; nothing from inside it is invented");
    assert.equal(h.store.getStream("2"), undefined, "a stream whose create never arrived has no row");

    const rows = h.store.listAllStreams();
    assert.deepEqual(rows.map((s) => s.streamId).sort(), ["1", "3", "4"]);
    for (const s of rows) {
      assert.notEqual(s.sender, null, `stream ${s.streamId} is complete, not a partial row`);
      assert.ok(
        BASELINE.some((f) => f.event.streamId === s.streamId && f.event.name === "stream_created" && !inGap(f)),
        `stream ${s.streamId} is backed by a journalled create`,
      );
    }

    // More ticks with nothing new do not quietly close the gap.
    const again = await h.pipeline.runTick();
    assert.equal(again.ok, true);
    assert.equal(h.pipeline.metrics().activeGaps, 1);
    h.store.close();
  });

  it("duplicate-after-gap-fill: full redelivery changes nothing", async () => {
    const h = await openGap();
    deliver(h.store, shuffled(GAP_EVENTS, fillSeed), fillBatchSize);
    sequencerOf(h.pipeline).backfillWindow({ from, to });
    const filled = snapshot(h.store);

    const total = deliver(h.store, shuffled([...BASELINE], 99), 4);
    assert.equal(total.inserted, 0);
    assert.equal(total.duplicates, N);
    assert.deepEqual(snapshot(h.store), filled);
    assert.deepEqual(counts(h.store), { streams: 4, events: N, outbox: N });
    assert.equal(h.pipeline.metrics().activeGaps, 0);
    h.store.close();
  });
});
