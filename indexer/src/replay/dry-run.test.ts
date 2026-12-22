import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamStore } from "../store.js";
import type { DecodedEvent } from "../types.js";
import {
  ArrayReplaySource,
  ReplayEngine,
  diffStreams,
  formatReplayDryRunJson,
  formatReplayDryRunReport,
  type ReplayEventRow,
} from "./engine.js";
import { runDryRunCli } from "./dry-run-cli.js";

const CONTRACT = "C" + "A".repeat(55);
const SENDER = "G" + "A".repeat(55);
const RECIPIENT = "G" + "B".repeat(55);
const TOKEN = "C" + "C".repeat(55);

const stores: StreamStore[] = [];
function newStore(): StreamStore {
  const store = new StreamStore(":memory:");
  stores.push(store);
  return store;
}
afterEach(() => {
  while (stores.length) stores.pop()!.close();
});

function history(): ReplayEventRow[] {
  return [
    {
      id: "ev-1", streamId: "1", name: "stream_created", ledger: 10, ledgerClosedAt: "2026-01-01T00:00:10Z",
      payload: { sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: "1000", start_time: "1704067200", end_time: "1704153600", cancelable: true },
    },
    {
      id: "ev-2", streamId: "1", name: "withdrawn", ledger: 11, ledgerClosedAt: "2026-01-01T00:00:11Z",
      payload: { recipient: RECIPIENT, amount: "100", withdrawn_total: "100" },
    },
    {
      id: "ev-3", streamId: "1", name: "stream_topped_up", ledger: 12, ledgerClosedAt: "2026-01-01T00:00:12Z",
      payload: { sender: SENDER, amount: "500", new_deposit: "1500" },
    },
    {
      id: "ev-4", streamId: "1", name: "stream_cancelled", ledger: 13, ledgerClosedAt: "2026-01-01T00:00:13Z",
      payload: { cancelled_by: SENDER, recipient_amount: "300", sender_amount: "700" },
    },
  ];
}

function options(overrides: Record<string, unknown> = {}) {
  return { job: "dry-job", contractId: CONTRACT, fromLedger: 10, toLedger: 13, ...overrides };
}

/** Every table's rows, in a stable order — the logical bytes of the store. */
function snapshot(store: StreamStore): string {
  const tables = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string }>;
  return tables
    .map(({ name }) => {
      const rows = store.db.prepare(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>;
      const sorted = rows.map((r) => JSON.stringify(r)).sort();
      return `${name}\n${sorted.join("\n")}`;
    })
    .join("\n--\n");
}

test("dry-run over the fixture corpus matches the subsequent real replay", async () => {
  const candidates = [
    new URL("../../fixtures/replay-corpus.json", import.meta.url),
    new URL("../../../fixtures/replay-corpus.json", import.meta.url),
  ];
  const path = candidates.map((c) => fileURLToPath(c)).find((p) => existsSync(p))!;
  const corpus = JSON.parse(readFileSync(path, "utf8")) as {
    contractId: string;
    events: ReplayEventRow[];
  };
  const ledgers = corpus.events.map((e) => e.ledger);
  const range = { fromLedger: Math.min(...ledgers), toLedger: Math.max(...ledgers) };

  const store = newStore();
  const engine = new ReplayEngine(store, new ArrayReplaySource(corpus.events));
  const before = store.listAllStreams();
  const report = await engine.dryRun({ job: "corpus", contractId: corpus.contractId, ...range, redact: false });

  // Empty store: everything is reported as created.
  assert.equal(report.counts.created, 2);
  assert.deepEqual(report.created.map((c) => c.streamId), ["1001", "1002"]);
  assert.equal(report.created[0].statusAfter, "cancelled");
  assert.equal(report.counts.errors, 0);
  assert.equal(store.listAllStreams().length, 0, "dry-run committed nothing");

  const real = await engine.run({ job: "corpus", contractId: corpus.contractId, ...range, redact: false });
  const actual = diffStreams(before, store.listAllStreams());
  assert.deepEqual(report.created, actual.created, "dry-run diff == real replay diff");
  assert.deepEqual(report.balances, actual.balances);
  assert.equal(report.stateRootAfter, real.stateRoot);
  assert.equal(report.counts.applied, real.events);
});

test("store, checkpoints and outbox are byte-identical before/after dry-run", async () => {
  const store = newStore();
  store.outbox.createConsumer({ id: "push-a", kind: "push", url: "https://example.invalid/hook", max_attempts: 1 });
  const live: DecodedEvent = {
    id: "live-1", pagingToken: "live-1", ledger: 9, ledgerClosedAt: "2026-01-01T00:00:09Z",
    contractId: CONTRACT, name: "stream_created", streamId: "9",
    data: { sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: "5", start_time: "1", end_time: "2", cancelable: true },
  };
  store.ingest(live); // journals + queues an outbox intent
  const engine = new ReplayEngine(store, new ArrayReplaySource(history()));
  engine.checkpoints.record("dry-job", 9, "root-before", "2026-01-01T00:00:00Z");

  const dumpBefore = snapshot(store);
  const bytesBefore = store.db.serialize();
  const report = await engine.dryRun(options());
  assert.equal(report.counts.created, 1);
  assert.equal(report.checkpointWatermark, 9);
  assert.equal(snapshot(store), dumpBefore, "every table identical after dry-run");
  assert.ok(store.db.serialize().equals(bytesBefore), "database image byte-identical after dry-run");
  assert.equal(engine.checkpoint("dry-job")!.watermark, 9, "checkpoint not advanced");
  assert.equal(store.outbox.stats().depth.pending, 1, "no outbox side effect");
});

test("dry-run on a store without a checkpoint table creates nothing", async () => {
  const store = newStore();
  const engine = new ReplayEngine(store, new ArrayReplaySource(history()));
  const before = snapshot(store);
  await engine.dryRun(options());
  assert.equal(snapshot(store), before);
  assert.equal(engine.checkpoint("dry-job"), undefined);
});

test("replay of an already-applied range reports zero changes", async () => {
  const store = newStore();
  const engine = new ReplayEngine(store, new ArrayReplaySource(history()));
  await engine.run(options());

  const checkpointed = await engine.dryRun(options());
  assert.equal(checkpointed.skippedRanges, 1);
  assert.equal(checkpointed.counts.created + checkpointed.counts.updated + checkpointed.counts.cancelled, 0);
  assert.equal(checkpointed.stateRootBefore, checkpointed.stateRootAfter);

  const ignored = await engine.dryRun(options({ ignoreCheckpoint: true }));
  assert.equal(ignored.counts.duplicates, 4, "already-journalled rows are duplicates");
  assert.equal(ignored.counts.applied, 0);
  assert.equal(ignored.counts.created + ignored.counts.updated + ignored.counts.cancelled, 0);
  assert.equal(ignored.counts.balancesChanged, 0);
});

test("created/updated/cancelled and balance changes are classified with field diffs", async () => {
  const store = newStore();
  const engine = new ReplayEngine(store, new ArrayReplaySource(history()));
  await engine.run(options({ toLedger: 11 })); // stream 1 active, withdrawn 100

  const report = await engine.dryRun(options({ fromLedger: 12, ignoreCheckpoint: true }));
  assert.equal(report.counts.cancelled, 1);
  assert.equal(report.counts.created, 0);
  assert.equal(report.cancelled[0].streamId, "1");
  assert.equal(report.cancelled[0].statusBefore, "active");
  const statusChange = report.cancelled[0].changes.find((c) => c.field === "status");
  assert.deepEqual(statusChange, { field: "status", before: "active", after: "cancelled" });
  assert.ok(
    report.balances.some((b) => b.field === "deposit" && b.before === "1000" && b.after === "1500"),
    "top-up balance change listed",
  );
  assert.ok(report.balances.some((b) => b.field === "withdrawn" && b.after === "400"));
  assert.equal(report.counts.balancesChanged, 1);

  const text = formatReplayDryRunReport(report);
  assert.match(text, /DRY RUN — nothing was changed/);
  assert.match(text, /cancelled=1/);
  assert.match(text, /stream 1 deposit: 1000 -> 1500/);
  const json = JSON.parse(formatReplayDryRunJson(report)) as typeof report;
  assert.equal(json.counts.cancelled, 1);
  assert.equal(json.mode, "dry-run");
});

test("duplicates inside the range and skipped rows are counted", async () => {
  const rows = history();
  rows.push({ ...rows[1] }); // duplicate withdrawn
  rows.push({
    id: "ev-admin", streamId: null, name: "contract_frozen_state_changed", ledger: 13,
    ledgerClosedAt: "2026-01-01T00:00:13Z", payload: { frozen: true },
  });
  const store = newStore();
  const report = await new ReplayEngine(store, new ArrayReplaySource(rows)).dryRun(options());
  assert.equal(report.counts.events, 6);
  assert.equal(report.counts.duplicates, 1);
  assert.equal(report.counts.skipped, 1, "stream-less row journalled, not projected");
  assert.equal(report.counts.applied, 4);
});

test("upcaster version mismatch mid-range is an error entry, not a silent skip", async () => {
  const rows = history();
  rows[2] = { ...rows[2], name: "stream_paused", payload: {}, schemaVersion: 0 };
  const store = newStore();
  const engine = new ReplayEngine(store, new ArrayReplaySource(rows));
  const report = await engine.dryRun(options());
  assert.equal(report.counts.errors, 1);
  assert.equal(report.errors[0].eventId, "ev-3");
  assert.match(report.errors[0].error, /MissingUpcasterError/);
  assert.equal(report.counts.applied, 3, "the rest of the range still previews");
  assert.match(formatReplayDryRunReport(report), /errors:/);
  // A real run over the same range still fails closed.
  await assert.rejects(engine.run(options()), /no upcaster registered/);
});

test("huge ranges truncate detail but keep exact counts", async () => {
  const rows: ReplayEventRow[] = [];
  for (let i = 1; i <= 10; i++) {
    rows.push({
      id: `ev-${i}`, streamId: String(i), name: "stream_created", ledger: 100 + i,
      ledgerClosedAt: "2026-01-01T00:00:00Z",
      payload: { sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: "1", start_time: "1", end_time: "2", cancelable: true },
    });
  }
  const store = newStore();
  const report = await new ReplayEngine(store, new ArrayReplaySource(rows)).dryRun({
    job: "big", contractId: CONTRACT, fromLedger: 100, toLedger: 200, maxDetail: 3,
  });
  assert.equal(report.counts.created, 10, "exact count");
  assert.equal(report.created.length, 3, "bounded detail");
  assert.equal(report.truncation.truncated, true);
  assert.equal(report.truncation.omitted.created, 7);
  assert.match(report.truncation.note!, /counts are exact/);
  assert.match(formatReplayDryRunReport(report), /7 more \(truncated\)/);
});

test("from-scratch preview ignores the live projection", async () => {
  const store = newStore();
  const engine = new ReplayEngine(store, new ArrayReplaySource(history()));
  await engine.run(options());
  const report = await engine.dryRun(options({ emptyShadow: true }));
  assert.equal(report.counts.created, 1);
  assert.equal(report.counts.duplicates, 0);
  assert.equal(report.stateRootAfter, engine.checkpoint("dry-job")!.stateRoot);
});

test("CLI previews a journalled range as JSON and text without writing", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "replay-dry-")), "indexer.sqlite");
  const seed = new StreamStore(dbPath);
  for (const row of history()) {
    seed.db
      .prepare("INSERT INTO events (id, stream_id, name, ledger, ledger_closed_at, payload) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.id, row.streamId, row.name, row.ledger, row.ledgerClosedAt, JSON.stringify(row.payload));
  }
  seed.close();

  const out: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s) };
  const code = await runDryRunCli(
    ["--db", dbPath, "--contract", CONTRACT, "--from", "10", "--to", "13", "--from-scratch", "--json"],
    io,
  );
  assert.equal(code, 0);
  const report = JSON.parse(out.at(-1)!);
  assert.equal(report.mode, "dry-run");
  assert.equal(report.counts.created, 1);

  assert.equal(
    await runDryRunCli(["--db", dbPath, "--contract", CONTRACT, "--from", "10", "--to", "13"], io),
    0,
  );
  assert.match(out.at(-1)!, /DRY RUN/);
  assert.match(out.at(-1)!, /duplicates=4/, "journalled rows preview as duplicates against the live store");

  assert.equal(await runDryRunCli(["--from", "10"], io), 2);
  assert.equal(await runDryRunCli(["--help"], io), 0);
});
