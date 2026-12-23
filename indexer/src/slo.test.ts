import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_SLO_CONFIG,
  SloService,
  SliRecorder,
  burnRate,
  computeFreshness,
  errorBudgetRemaining,
  outboxAlertSink,
  parseSloConfig,
  type SloAlertPayload,
  type SloConfig,
  type SloSurfaceConfig,
} from "./slo.js";
import { StreamStore } from "./store.js";
import { createApp } from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function testConfig(overrides: Partial<SloConfig> = {}): SloConfig {
  const surface: SloSurfaceConfig = {
    objective: 0.99,
    windowMs: 60_000,
    staleAfterMs: 1_000,
    rules: [
      { name: "fast-burn", severity: "page", windowsMs: [10_000], burnRate: 14.4 },
      { name: "slow-burn", severity: "ticket", windowsMs: [30_000], burnRate: 1_000_000 },
    ],
  };
  return {
    ...DEFAULT_SLO_CONFIG,
    sampleIntervalMs: 1_000,
    retentionMs: 120_000,
    cooldownMs: 10_000,
    repeatMs: 0,
    restartSuppressionMs: 60_000,
    metaAlertOutboxLagMs: 5_000,
    readSurfaceStaleAfterMs: 5_000,
    surfaces: { ingest: { ...surface }, analytics: { ...surface }, webhook: { ...surface } },
    ...overrides,
  };
}

class MemoryKv {
  readonly values = new Map<string, string>();
  getState(key: string): string | undefined {
    return this.values.get(key);
  }
  setState(key: string, value: string): void {
    this.values.set(key, value);
  }
}

function collectSink() {
  const emitted: SloAlertPayload[] = [];
  const fallbacks: SloAlertPayload[] = [];
  return {
    emitted,
    fallbacks,
    sink: {
      emit(payload: SloAlertPayload) {
        emitted.push(payload);
      },
      fallback(payload: SloAlertPayload) {
        fallbacks.push(payload);
      },
    },
  };
}

describe("lag SLO burn rate math", () => {
  it("computes error ratio and burn rate over a window from a fixture series", () => {
    const recorder = new SliRecorder(testConfig());
    const now = 100_000;
    // 50 samples in the last 10s: 10 are bad (lag > 1s) -> 20% error ratio.
    for (let i = 0; i < 50; i++) {
      const atMs = now - 10_000 + i * 200;
      recorder.record("ingest", { atMs, lagMs: i < 10 ? 5_000 : 100 });
    }
    const samples = recorder.history("ingest", now, 10_000);
    const burn = burnRate(samples, 10_000, now, 0.99);
    assert.equal(burn.samples, 50);
    assert.equal(burn.bad_samples, 10);
    assert.ok(Math.abs(burn.error_ratio - 0.2) < 1e-9);
    // 0.2 / 0.01 = 20x burn.
    assert.ok(Math.abs(burn.burn_rate - 20) < 1e-9);
  });

  it("returns zero burn for an empty window and tracks error budget remaining", () => {
    const recorder = new SliRecorder(testConfig());
    assert.equal(burnRate(recorder.history("analytics", 10_000, 10_000), 10_000, 10_000, 0.99).burn_rate, 0);
    const now = 100_000;
    for (let i = 0; i < 20; i++) {
      recorder.record("analytics", { atMs: now - 20_000 + i * 1_000, lagMs: i < 4 ? 9_000 : 100 });
    }
    const budget = errorBudgetRemaining(recorder.history("analytics", now, 60_000), 60_000, now, 0.99);
    // Budget is 600ms of the 60s window; 20% of 60s = 12s consumed -> 0 left.
    assert.ok(Math.abs(budget.budget_ms - 600) < 1e-6);
    assert.equal(budget.remaining_ms, 0);
    assert.equal(budget.fraction, 0);
  });

  it("prunes samples older than retention", () => {
    const recorder = new SliRecorder(testConfig());
    recorder.record("ingest", { atMs: 1_000, lagMs: 100 });
    recorder.record("ingest", { atMs: 200_000, lagMs: 100 });
    assert.equal(recorder.history("ingest", 200_000).length, 1);
  });
});

describe("multi-window burn-rate alerts", () => {
  it("fires once (dedupe), resolves when healthy, and respects cooldown", () => {
    const cfg = testConfig();
    const kv = new MemoryKv();
    const { emitted, sink } = collectSink();
    let now = 1_000_000;
    const service = new SloService(cfg, kv, sink, () => now);

    // Feed 10s of bad ingest samples at 1s cadence.
    for (let i = 0; i < 10; i++) {
      service.record("ingest", { atMs: now, lagMs: 5_000, ledger: 10 });
      now += 1_000;
    }
    const first = service.evaluate({ nowMs: now });
    assert.equal(first.length, 1);
    assert.equal(first[0].state, "firing");
    assert.equal(first[0].rule, "fast-burn");
    assert.equal(first[0].severity, "page");
    assert.equal(emitted.length, 1);

    // Dedupe: repeated evaluation while still firing emits nothing new.
    service.record("ingest", { atMs: now, lagMs: 5_000, ledger: 10 });
    assert.equal(service.evaluate({ nowMs: now }).length, 0);

    // Healthy samples make every window clear -> one resolved notification.
    for (let i = 0; i < 40; i++) {
      now += 2_000;
      service.record("ingest", { atMs: now, lagMs: 100, ledger: 10 });
    }
    const resolved = service.evaluate({ nowMs: now });
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].state, "resolved");
    assert.equal(resolved[0].dedupe_key, first[0].dedupe_key);

    // Re-fire inside cooldown is suppressed.
    const beforeCooldown = now + 1_000;
    for (let i = 0; i < 10; i++) {
      service.record("ingest", { atMs: beforeCooldown + i * 1_000, lagMs: 5_000, ledger: 10 });
    }
    assert.equal(service.evaluate({ nowMs: beforeCooldown + 5_000 }).length, 0);

    // After cooldown, the same rule fires again.
    now = beforeCooldown + cfg.cooldownMs + 20_000;
    for (let i = 0; i < 10; i++) {
      service.record("ingest", { atMs: now - 9_000 + i * 1_000, lagMs: 5_000, ledger: 10 });
    }
    const again = service.evaluate({ nowMs: now });
    assert.equal(again.length, 1);
    assert.equal(again[0].state, "firing");
  });

  it("requires every window of a multi-window rule to exceed the threshold", () => {
    const cfg = testConfig();
    cfg.surfaces.ingest.rules = [{ name: "fast-burn", severity: "page", windowsMs: [10_000, 60_000], burnRate: 14.4 }];
    cfg.retentionMs = 120_000;
    const service = new SloService(cfg, new MemoryKv(), collectSink().sink, () => 200_000);
    // Bad only in the last 10s; the 60s window still has plenty of good samples
    // (100 good + 10 bad = 9.1 % error, below the 14.4x page threshold).
    for (let i = 0; i < 100; i++) {
      service.record("ingest", { atMs: 140_000 + i * 500, lagMs: 100, ledger: 1 });
    }
    for (let i = 0; i < 10; i++) {
      service.record("ingest", { atMs: 190_999 + i * 1_000, lagMs: 5_000, ledger: 1 });
    }
    assert.equal(service.evaluate({ nowMs: 200_000 }).length, 0);
  });

  it("does not fire during restart suppression and re-baselines on catch-up", () => {
    const cfg = testConfig();
    const kv = new MemoryKv();
    const { emitted, sink } = collectSink();
    let now = 500_000;
    const service = new SloService(cfg, kv, sink, () => now);
    service.noteRestart("process_start", now + 30_000);
    for (let i = 0; i < 10; i++) {
      service.record("ingest", { atMs: now, lagMs: 9_000, ledger: 1 });
      now += 1_000;
    }
    assert.equal(service.evaluate({ nowMs: now }).length, 0, "suppressed restart must not page");
    assert.equal(service.status(now).suppressed, true);
    service.noteCatchUpComplete(now);
    assert.equal(service.status(now).suppressed, false);
    assert.equal(service.getRecorder().history("ingest", now).length, 0, "catch-up drops stale samples");
    assert.equal(emitted.length, 0);
  });

  it("suppresses planned maintenance windows", () => {
    const cfg = testConfig();
    const service = new SloService(cfg, new MemoryKv(), collectSink().sink, () => 800_000);
    service.setMaintenance(790_000, 810_000);
    for (let i = 0; i < 10; i++) {
      service.record("ingest", { atMs: 790_000 + i * 1_000, lagMs: 9_000, ledger: 1 });
    }
    assert.equal(service.evaluate({ nowMs: 800_000 }).length, 0);
    assert.equal(service.status(800_000).maintenance?.until_ms, 810_000);
    service.clearMaintenance();
    assert.equal(service.evaluate({ nowMs: 800_000 }).length, 1);
  });

  it("distinguishes an upstream RPC outage from an indexer fault", () => {
    const cfg = testConfig();
    const service = new SloService(cfg, new MemoryKv(), collectSink().sink, () => 900_000);
    service.setRpcHealthy(false);
    for (let i = 0; i < 10; i++) service.record("ingest", { atMs: 890_000 + i * 1_000, lagMs: 9_000, ledger: 1 });
    const upstream = service.evaluate({ nowMs: 900_000 });
    assert.equal(upstream[0].cause, "upstream_rpc");

    const second = new SloService(cfg, new MemoryKv(), collectSink().sink, () => 900_000);
    second.setRpcHealthy(true);
    for (let i = 0; i < 10; i++) second.record("analytics", { atMs: 890_000 + i * 1_000, lagMs: 9_000, ledger: 1 });
    const fault = second.evaluate({ nowMs: 900_000 });
    assert.equal(fault[0].cause, "indexer_fault");
  });

  it("raises a visible meta-alert when the alert delivery path lags or dead-letters", () => {
    const cfg = testConfig();
    const { emitted, fallbacks, sink } = collectSink();
    const service = new SloService(cfg, new MemoryKv(), sink, () => 300_000);
    const lagging = service.evaluateDelivery(
      { depth: { pending: 5, in_flight: 1, delivered: 0, dead: 0 }, oldestPendingAgeMs: 60_000 },
      300_000
    );
    assert.ok(lagging);
    assert.equal(lagging.surface, "delivery");
    assert.equal(lagging.cause, "alert_delivery");
    assert.equal(fallbacks.length, 1, "fallback log always sees the meta-alert");
    assert.equal(emitted.length, 1);
    assert.equal(service.status(300_000).delivery.meta_alert, true);

    // Deduped while still degraded.
    assert.equal(service.evaluateDelivery({ depth: { pending: 5, in_flight: 0, delivered: 0, dead: 1 }, oldestPendingAgeMs: 0 }, 301_000), null);

    const resolved = service.evaluateDelivery(
      { depth: { pending: 0, in_flight: 0, delivered: 10, dead: 0 }, oldestPendingAgeMs: 0 },
      302_000
    );
    assert.equal(resolved?.state, "resolved");
    assert.equal(service.status(302_000).delivery.meta_alert, false);
  });
});

describe("freshness contract", () => {
  it("handles ledger/wall-clock skew without false staleness", () => {
    const ahead = computeFreshness({
      surface: "rest",
      nowMs: 100_000,
      asOfMs: 110_000, // ledger clock ahead of wall clock
      ledger: 42,
      staleAfterMs: 30_000,
      maxClockSkewMs: 30_000,
    });
    assert.equal(ahead.lag_seconds, 0);
    assert.equal(ahead.stale, false);
    assert.equal(ahead.as_of_ledger, 42);

    const skewed = computeFreshness({
      surface: "graphql",
      nowMs: 100_000,
      asOfMs: 40_000,
      ledger: 42,
      staleAfterMs: 30_000,
      maxClockSkewMs: 5_000,
    });
    // 60s behind, 5s tolerated skew -> 55s lag -> stale.
    assert.equal(skewed.lag_seconds, 55);
    assert.equal(skewed.stale, true);
    assert.equal(skewed.surface, "graphql");
  });

  it("serves freshness headers on read APIs, a freshness field on /health, and the status endpoint", async () => {
    const dbPath = path.resolve(__dirname, `test-slo-${Date.now()}.sqlite`);
    const store = new StreamStore(dbPath);
    try {
      store.setState("lastLedger", "77");
      const cfg = testConfig();
      const kv = new MemoryKv();
      const service = new SloService(cfg, kv, {
        emit() {},
        fallback() {},
      });
      service.noteCatchUpComplete();
      service.record("ingest", { atMs: Date.now(), lagMs: 500, ledger: 77 });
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
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { service }
      );
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;
      try {
        const res = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
          http
            .get(`http://127.0.0.1:${port}/health`, (r) => {
              let body = "";
              r.on("data", (c) => (body += c));
              r.on("end", () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body }));
            })
            .on("error", reject);
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers["x-streampay-as-of-ledger"], "77");
        assert.equal(res.headers["x-streampay-stale"], "false");
        assert.equal(res.headers["x-streampay-freshness-surface"], "rest");
        assert.ok(typeof res.headers["x-streampay-lag-seconds"] === "string");
        const health = JSON.parse(res.body);
        assert.equal(health.freshness.as_of_ledger, 77);
        assert.equal(health.freshness.stale, false);

        const statusRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          http
            .get(`http://127.0.0.1:${port}/api/slo/status`, (r) => {
              let body = "";
              r.on("data", (c) => (body += c));
              r.on("end", () => resolve({ status: r.statusCode ?? 0, body }));
            })
            .on("error", reject);
        });
        assert.equal(statusRes.status, 200);
        const status = JSON.parse(statusRes.body);
        assert.equal(status.surfaces.ingest.latest_lag_ms, 500);
        assert.ok("current_burn" in status.surfaces.ingest);
        assert.ok("error_budget" in status.surfaces.ingest);
        assert.ok("state" in status.surfaces.analytics);
        assert.ok("state" in status.surfaces.webhook);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      store.close();
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    }
  });

  it("delivers alerts through the outbox journal", () => {
    const dbPath = path.resolve(__dirname, `test-slo-outbox-${Date.now()}.sqlite`);
    const store = new StreamStore(dbPath);
    try {
      store.outbox.createConsumer({ id: "push-slo", kind: "push", url: "https://example.test/hook" });
      const cfg = testConfig();
      const service = new SloService(
        cfg,
        { getState: (k) => store.getState(k), setState: (k, v) => store.setState(k, v) },
        outboxAlertSink((event) => store.outbox.enqueueEvent(event), () => {})
      );
      for (let i = 0; i < 10; i++) service.record("ingest", { atMs: 1_000_000 + i * 1_000, lagMs: 9_000, ledger: 5 });
      const alerts = service.evaluate({ nowMs: 1_010_000 });
      assert.equal(alerts.length, 1);
      const pending = store.outbox.listIntents({ consumerId: "push-slo", limit: 10 });
      assert.equal(pending.length, 1);
      assert.equal(pending[0].name, "slo_alert");
      assert.equal(pending[0].payload["rule"], "fast-burn");
      assert.equal(pending[0].payload["state"], "firing");
    } finally {
      store.close();
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    }
  });
});

describe("SLO configuration validation", () => {
  it("uses sane defaults when no environment is set", () => {
    const { config } = parseSloConfig({});
    assert.equal(config.enabled, true);
    assert.equal(config.surfaces.ingest.objective, 0.99);
    assert.equal(config.surfaces.ingest.rules[0].name, "fast-burn");
    assert.deepEqual(config.surfaces.ingest.rules[0].windowsMs, [5 * 60_000, 60 * 60_000]);
  });

  it("fails loudly on invalid thresholds", () => {
    assert.throws(() => parseSloConfig({ SLO_FAST_BURN_RATE: "nope" }), /SLO_FAST_BURN_RATE/);
    assert.throws(() => parseSloConfig({ SLO_OBJECTIVE: "1.5" }), /SLO_OBJECTIVE/);
    assert.throws(() => parseSloConfig({ SLO_ENABLED: "maybe" }), /SLO_ENABLED/);
    assert.throws(
      () => parseSloConfig({ SLO_MAINTENANCE_FROM_MS: "2000", SLO_MAINTENANCE_UNTIL_MS: "1000" }),
      /SLO_MAINTENANCE_UNTIL_MS/
    );
    assert.throws(
      () => parseSloConfig({ SLO_RETENTION_MS: "1000" }),
      /SLO_RETENTION_MS/
    );
    assert.throws(() => parseSloConfig({ SLO_FAST_BURN_WINDOW_MS: "10" }), /SLO_FAST_BURN_WINDOW_MS/);
  });
});
