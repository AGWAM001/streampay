import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { createApp } from "../index.js";
import type { DecodedEvent, EventValue } from "../types.js";
import { StreamStore } from "../store.js";
import { HealthService } from "./store.js";
import {
  DEFAULT_HEALTH_SCORING,
  HEALTH_FACTOR_WEIGHTS,
  scoreStream,
  type HealthFactorName,
} from "./scoring.js";

const BASE_SEC = 1_767_225_600;
const BASE_MS = BASE_SEC * 1000;
const SENDER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const RECIPIENT = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const TOKEN = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function at(seconds: number): string {
  return new Date(BASE_MS + seconds * 1000).toISOString();
}

function event(
  id: string,
  name: string,
  ledger: number,
  seconds: number,
  data: Record<string, EventValue>,
  streamId: string | null,
): DecodedEvent {
  return {
    id,
    pagingToken: String(ledger),
    ledger,
    ledgerClosedAt: at(seconds),
    contractId: "Ccontract",
    name,
    streamId,
    data,
  };
}

function seed(store: StreamStore): void {
  // Stream 1: 10,000 over 1,000s, claim 500 at 100s (healthy).
  store.ingest(
    event("h1-create", "stream_created", 10, 1, {
      sender: SENDER,
      recipient: RECIPIENT,
      token: TOKEN,
      deposit: 10_000n,
      start_time: BigInt(BASE_SEC),
      end_time: BigInt(BASE_SEC + 1_000),
      cancelable: true,
    }, "1"),
  );
  store.ingest(
    event("h1-withdraw", "withdrawn", 11, 100, {
      recipient: RECIPIENT,
      amount: 500n,
      withdrawn_total: 500n,
    }, "1"),
  );
  // Final claim at the scheduled end: stream 1 completes with zero unclaimed.
  store.ingest(
    event("h1-withdraw-final", "withdrawn", 17, 1_000, {
      recipient: RECIPIENT,
      amount: 9_500n,
      withdrawn_total: 10_000n,
    }, "1"),
  );
  // Stream 2: 1,000 over 100s; fully funded and near/at its end at as_of 1000s.
  store.ingest(
    event("h2-create", "stream_created", 12, 2, {
      sender: SENDER,
      recipient: RECIPIENT,
      token: TOKEN,
      deposit: 1_000n,
      start_time: BigInt(BASE_SEC),
      end_time: BigInt(BASE_SEC + 100),
      cancelable: true,
    }, "2"),
  );
  // Stream 3: 5,000 over 500s, paused at 150s (runway must freeze).
  store.ingest(
    event("h3-create", "stream_created", 13, 3, {
      sender: SENDER,
      recipient: RECIPIENT,
      token: TOKEN,
      deposit: 5_000n,
      start_time: BigInt(BASE_SEC),
      end_time: BigInt(BASE_SEC + 500),
      cancelable: true,
    }, "3"),
  );
  store.ingest(
    event("h3-pause", "stream_paused", 14, 150, {
      paused_at: BigInt(BASE_SEC + 150),
    }, "3"),
  );
  // Stream 4: 10,000 over 1,000s, topped up +1,000 at 100s.
  store.ingest(
    event("h4-create", "stream_created", 15, 4, {
      sender: SENDER,
      recipient: RECIPIENT,
      token: TOKEN,
      deposit: 10_000n,
      start_time: BigInt(BASE_SEC),
      end_time: BigInt(BASE_SEC + 1_000),
      cancelable: true,
    }, "4"),
  );
  store.ingest(
    event("h4-topup", "stream_topped_up", 16, 100, {
      sender: SENDER,
      amount: 1_000n,
      new_deposit: 11_000n,
    }, "4"),
  );
}

test("scoring is deterministic, explainable, and handles near-end and paused streams", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  seed(store);
  store.facts.refresh();
  const asOf = BASE_MS + 1_200_000;
  const ledger = 16;
  const scores = new Map<string, ReturnType<typeof scoreStream>>();
  for (const id of ["1", "2", "3", "4"]) {
    const state = store.facts.getState(id)!;
    const events = store.facts.listEvents(id, undefined, asOf);
    const score = scoreStream({
      state,
      asOfMs: asOf,
      asOfLedger: ledger,
      rateChanges: events.filter((item) => item.name === "rate_change_accepted").length,
      topUps: events.filter((item) => item.name === "stream_topped_up").length,
    });
    scores.set(id, score);
    assert.equal(score.factors.length, 6);
    const weightTotal = score.factors.reduce((sum, item) => sum + item.weight, 0);
    assert.equal(weightTotal, 100);
    for (const name of Object.keys(HEALTH_FACTOR_WEIGHTS) as HealthFactorName[]) {
      assert.ok(score.factors.some((item) => item.name === name), `missing factor ${name}`);
    }
    assert.ok(score.score >= 0 && score.score <= 100);
    assert.match(score.input_hash, /^sha256:[0-9a-f]{64}$/);
    // Re-scoring the identical input yields identical output (determinism).
    const again = scoreStream({
      state,
      asOfMs: asOf,
      asOfLedger: ledger,
      rateChanges: 0,
      topUps: events.filter((item) => item.name === "stream_topped_up").length,
    });
    assert.equal(again.input_hash, score.input_hash);
  }

  const healthy = scores.get("1")!;
  assert.equal(healthy.band, "healthy");
  assert.equal(healthy.factors.find((item) => item.name === "funding_coverage")?.score, 100);
  assert.equal(healthy.factors.find((item) => item.name === "claim_cadence")?.score, 100);

  // Near/at scheduled end with full funding: ending itself is not unhealthy.
  const nearEnd = scores.get("2")!;
  assert.equal(nearEnd.runway_seconds, 0);
  assert.equal(nearEnd.factors.find((item) => item.name === "funding_coverage")?.score, 100);
  assert.equal(nearEnd.factors.find((item) => item.name === "runway")?.score, 100);
  assert.notEqual(nearEnd.band, "at_risk");

  // Paused stream: runway is frozen at the pause instant instead of decaying.
  const paused = scores.get("3")!;
  assert.equal(paused.status, "paused");
  assert.equal(paused.runway_seconds, 350);
  const state3 = store.facts.getState("3")!;
  const later = scoreStream({ state: state3, asOfMs: asOf + 10 * 86_400_000, asOfLedger: ledger });
  assert.equal(later.runway_seconds, paused.runway_seconds);
  const pauseFactor = paused.factors.find((item) => item.name === "pause_history")!;
  assert.ok(pauseFactor.score <= 70);
  assert.equal(pauseFactor.metrics.currently_paused, true);
  assert.match(pauseFactor.explanation, /currently paused/);

  // Top-up is reflected in the facts, the remaining escrow, and the factor explanation.
  const toppedUp = scores.get("4")!;
  assert.equal(store.facts.getState("4")!.deposit, 11_000n);
  assert.equal(toppedUp.remaining_escrow, "11000");
  assert.equal(toppedUp.factors.find((item) => item.name === "rate_stability")?.metrics.top_ups, 1);
  assert.equal(DEFAULT_HEALTH_SCORING.healthyMinScore, 75);
});

test("health recompute is reproducible, alerts respect durable cooldown, and rules are validated", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  seed(store);
  let clock = 1_700_000_000_000;
  const service = new HealthService(store.db, store.facts, store.webhooks, { now: () => clock });

  const first = service.recompute({ asOfMs: BASE_MS + 1_200_000 });
  assert.equal(first.streams_scored, 4);
  assert.equal(first.as_of_ms, BASE_MS + 1_200_000);
  assert.ok(first.watermark.as_of_ms > 0);

  const rowA = service.getScore("1")!;
  const snapshot = store.db
    .prepare("SELECT stream_id, score, band, factors_json, input_hash, as_of_ms, as_of_ledger FROM health_scores ORDER BY stream_id")
    .all();
  const rebuilt = service.recompute({ rebuild: true, asOfMs: BASE_MS + 1_200_000 });
  assert.equal(rebuilt.streams_scored, 4);
  const snapshotB = store.db
    .prepare("SELECT stream_id, score, band, factors_json, input_hash, as_of_ms, as_of_ledger FROM health_scores ORDER BY stream_id")
    .all();
  assert.deepEqual(snapshotB, snapshot, "backfill/recompute reproduces identical scores and factors");
  assert.equal(service.getScore("1")!.input_hash, rowA.input_hash);

  // Rule: unclaimed above 5% of deposit fires for stream 3 (paused, 30% unclaimed).
  const rule = service.createAlertRule({
    sender: SENDER,
    name: "unclaimed above 5 percent",
    metric: "unclaimed_ratio_bps",
    operator: "gt",
    threshold: 500,
    severity: "warning",
    cooldownMs: 60_000,
    id: "rule-unclaimed",
  });
  assert.equal(rule.threshold, "500");
  assert.throws(
    () => service.createAlertRule({
      sender: SENDER,
      name: "bad",
      metric: "score",
      operator: "approx",
      threshold: 50,
    }),
    /operator must be one of/,
  );
  assert.throws(
    () => service.createAlertRule({
      sender: SENDER,
      name: "bad amount",
      metric: "unclaimed_amount",
      operator: "gt",
      threshold: "1.5",
    }),
    /unsigned integer/,
  );

  const fired = service.recompute({ asOfMs: BASE_MS + 1_200_000 });
  assert.ok(fired.alerts_fired >= 1);
  const states = service.listAlertStates("rule-unclaimed");
  assert.ok(states.some((item) => item.stream_id === "3" && item.active));

  // Same ledger, inside cooldown: no repeat page.
  clock += 30_000;
  assert.equal(service.recompute({ asOfMs: BASE_MS + 1_200_000 }).alerts_fired, 0);

  // Restart: a fresh service instance reads durable cooldown state from SQLite.
  clock += 10_000;
  const restarted = new HealthService(store.db, store.facts, store.webhooks, { now: () => clock });
  assert.equal(restarted.recompute({ asOfMs: BASE_MS + 1_200_000 }).alerts_fired, 0);

  // After the cooldown the still-active condition pages once more.
  clock += 60_000;
  assert.ok(service.recompute({ asOfMs: BASE_MS + 1_200_000 }).alerts_fired >= 1);

  // Filters and address roll-ups
  const listed = service.listScores({ sender: SENDER, band: "healthy" });
  assert.ok(listed.scores.every((item) => item.band === "healthy"));
  assert.equal(listed.watermark.as_of_ms, BASE_MS + 1_200_000);
  service.recompute({ asOfMs: BASE_MS + 900_000 });
  const filtered = service.listScores({ sender: SENDER, endingWithinDays: 1 });
  assert.ok(filtered.scores.some((item) => item.stream_id === "4"));
  const rollup = service.addressRollup({ address: SENDER, role: "sender" });
  assert.equal(rollup.total_streams, 4);
  assert.equal(rollup.rollups.reduce((sum, item) => sum + item.streams, 0), 4);
});

test("health API enforces auth, address ownership and exposes score filters", async (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  seed(store);
  store.health.recompute({ asOfMs: BASE_MS + 1_200_000 });
  const tenantA = store.apiKeys.createKey(
    { tenantId: "tenant-a", name: "health read", scopes: ["analytics:read"] },
    "test",
    Date.now(),
  );
  const tenantB = store.apiKeys.createKey(
    { tenantId: "tenant-b", name: "other read", scopes: ["analytics:read"] },
    "test",
    Date.now(),
  );
  const app = createApp(
    store,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      health: store.health,
      defaultTenantId: "tenant-a",
      addressOwners: { [SENDER]: "tenant-a" },
    },
    undefined,
    undefined,
    undefined,
    { enabled: true },
  );
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  assert.equal((await fetch(`${base}/api/health/streams?sender=${SENDER}`)).status, 401);
  const ok = await fetch(`${base}/api/health/streams?sender=${SENDER}&band=healthy`, {
    headers: { "x-api-key": tenantA.plaintext },
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.ok(Array.isArray(body.scores));
  assert.ok(body.watermark.as_of_ms === BASE_MS + 1_200_000);

  const forbidden = await fetch(`${base}/api/health/streams?sender=${SENDER}`, {
    headers: { "x-api-key": tenantB.plaintext },
  });
  assert.equal(forbidden.status, 403);

  const single = await fetch(`${base}/api/health/streams/1`, {
    headers: { "x-api-key": tenantB.plaintext },
  });
  assert.equal(single.status, 403);
  const ownSingle = await fetch(`${base}/api/health/streams/1`, {
    headers: { "x-api-key": tenantA.plaintext },
  });
  assert.equal(ownSingle.status, 200);
  assert.equal((await ownSingle.json()).score.stream_id, "1");

  // Scoped read keys cannot mutate rules or recompute.
  const mutation = await fetch(`${base}/api/health/alerts/rules`, {
    method: "POST",
    headers: { "x-api-key": tenantA.plaintext, "content-type": "application/json" },
    body: JSON.stringify({
      sender: SENDER,
      name: "runway warning",
      metric: "runway_days",
      operator: "lt",
      threshold: 7,
    }),
  });
  assert.equal(mutation.status, 403);
});
