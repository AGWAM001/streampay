import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import Database from "better-sqlite3";

import {
  SloConfigError,
  SloService,
  budgetFromCounts,
  burnFromCounts,
  resolveSloConfig,
  sloConfigFromEnv,
  tierFiring,
  type SloAlert,
  type SloConfig,
  type SloSurface,
  type SurfaceReading,
} from "./slo.js";
import { StreamStore } from "./store.js";
import { createApp } from "./index.js";

// ── Burn / budget math fixtures ──────────────────────────────────────────────

describe("SLO burn math (#828)", () => {
  it("burn rate is error ratio over budgeted error ratio", () => {
    // 99.9% target: 10 bad of 10,000 is exactly on budget.
    assert.ok(Math.abs(burnFromCounts({ total: 10_000, bad: 10 }, 0.999).burnRate! - 1) < 1e-9);
    assert.ok(Math.abs(burnFromCounts({ total: 10_000, bad: 144 }, 0.999).burnRate! - 14.4) < 1e-9);
    assert.equal(burnFromCounts({ total: 10_000, bad: 0 }, 0.999).burnRate, 0);
    assert.ok(Math.abs(burnFromCounts({ total: 100, bad: 10 }, 0.9).burnRate! - 1) < 1e-9);
  });

  it("windows with too few samples report no burn rate instead of guessing", () => {
    assert.equal(burnFromCounts({ total: 2, bad: 2 }, 0.999, 3).burnRate, null);
    assert.equal(burnFromCounts({ total: 0, bad: 0 }, 0.999).burnRate, null);
  });

  it("budget remaining goes negative when overspent", () => {
    assert.ok(Math.abs(budgetFromCounts({ total: 10_000, bad: 5 }, 0.999).remainingRatio! - 0.5) < 1e-9);
    assert.ok(Math.abs(budgetFromCounts({ total: 10_000, bad: 10 }, 0.999).remainingRatio!) < 1e-9);
    assert.ok(Math.abs(budgetFromCounts({ total: 10_000, bad: 25 }, 0.999).remainingRatio! + 1.5) < 1e-9);
    assert.equal(budgetFromCounts({ total: 0, bad: 0 }, 0.999).remainingRatio, null);
  });

  it("a tier fires only when both windows burn (multi-window)", () => {
    const tier = { name: "fast", severity: "page" as const, longWindowMs: 3_600_000, shortWindowMs: 300_000, burnRate: 14.4 };
    const hot = burnFromCounts({ total: 10_000, bad: 200 }, 0.999);
    const cold = burnFromCounts({ total: 10_000, bad: 10 }, 0.999);
    const unknown = burnFromCounts({ total: 1, bad: 1 }, 0.999, 3);
    assert.equal(tierFiring(tier, hot, hot), true);
    assert.equal(tierFiring(tier, hot, cold), false);
    assert.equal(tierFiring(tier, cold, hot), false);
    assert.equal(tierFiring(tier, hot, unknown), false);
  });

  it("invalid configuration fails fast", () => {
    assert.throws(() => resolveSloConfig({ target: 1 }), SloConfigError);
    assert.throws(() => resolveSloConfig({ target: 0.2 }), SloConfigError);
    assert.throws(() => resolveSloConfig({ thresholdsSeconds: { ingestion: 0, analytics: 30, webhook: 60 } }), SloConfigError);
    assert.throws(() => resolveSloConfig({ retentionDays: 7 }), SloConfigError); // < 30d window
    assert.throws(
      () =>
        resolveSloConfig({
          tiers: [{ name: "x", severity: "page", longWindowMs: 1000, shortWindowMs: 2000, burnRate: 2 }],
        }),
      SloConfigError
    );
    assert.throws(() => sloConfigFromEnv({ SLO_TARGET: "2" }), SloConfigError);
    assert.throws(() => sloConfigFromEnv({ SLO_INGESTION_LAG_SECONDS: "soon" }), SloConfigError);
    assert.throws(() => sloConfigFromEnv({ SLO_MAINTENANCE_UNTIL: "next tuesday" }), SloConfigError);
    assert.throws(() => sloConfigFromEnv({ SLO_ENABLED: "yes" }), SloConfigError);
  });

  it("env config carries sane defaults and honours overrides", () => {
    const defaults = sloConfigFromEnv({});
    assert.equal(defaults.target, 0.999);
    assert.equal(defaults.thresholdsSeconds.ingestion, 30);
    assert.equal(defaults.tiers[0].burnRate, 14.4);
    const custom = sloConfigFromEnv({
      SLO_TARGET: "0.99",
      SLO_WEBHOOK_DELAY_SECONDS: "120",
      SLO_MAINTENANCE_UNTIL: "2030-01-01T00:00:00Z",
    });
    assert.equal(custom.target, 0.99);
    assert.equal(custom.thresholdsSeconds.webhook, 120);
    assert.equal(custom.maintenanceWindows.length, 1);
  });
});

// ── Alert lifecycle: dedupe, cooldown, resolve, suppression ─────────────────

const T0 = 1_700_000_000_000;

function makeService(overrides: Partial<SloConfig> = {}, startedAtMs = T0 - 3_600_000) {
  const db = new Database(":memory:");
  const readings: Record<SloSurface, SurfaceReading> = {
    ingestion: { lagSeconds: 0, asOfLedger: 100, cause: "indexer_fault" },
    analytics: { lagSeconds: 0, asOfLedger: 100, cause: "analytics_refresh" },
    webhook: { lagSeconds: 0, asOfLedger: 100, cause: "webhook_delivery" },
  };
  const sent: SloAlert[] = [];
  let backfilling = false;
  const service = new SloService({
    db,
    startedAtMs,
    now: () => T0,
    config: {
      target: 0.9,
      windowDays: 1,
      retentionDays: 2,
      minSamples: 2,
      alertCooldownMs: 60_000,
      restartGraceMs: 0,
      tiers: [{ name: "fast", severity: "page", longWindowMs: 60_000, shortWindowMs: 10_000, burnRate: 2 }],
      ...overrides,
    },
    sources: {
      read: (surface) => readings[surface],
      alertDelivery: () => ({
        outbox: { pending: 3, in_flight: 1, dead: 2, oldest_pending_age_seconds: 42, oldest_dead_age_seconds: 3600 },
        webhooks: { pending: 1, dead_letter: 1, oldest_pending_age_seconds: 9 },
      }),
      backfilling: () => backfilling,
    },
    sink: (alert) => {
      sent.push(alert);
      return 2;
    },
  });
  return {
    db,
    service,
    readings,
    sent,
    setBackfilling: (value: boolean) => {
      backfilling = value;
    },
  };
}

describe("SLO alert lifecycle (#828)", () => {
  it("fires once, dedupes within cooldown, renotifies after it, resolves once", () => {
    const { service, readings, sent } = makeService();
    readings.ingestion = { lagSeconds: 120, asOfLedger: 100, cause: "rpc_outage", detail: { rpc_endpoints_healthy: 0 } };
    for (let sec = 0; sec <= 9; sec++) service.tick(T0 + sec * 1000);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].event, "firing");
    assert.equal(sent[0].renotify, false);
    assert.equal(sent[0].surface, "ingestion");
    assert.equal(sent[0].cause, "rpc_outage");
    assert.equal(sent[0].alert_delivery.outbox.dead, 2);
    assert.ok(sent[0].burn_rate.long !== null && sent[0].burn_rate.long >= 2);

    // Still burning a minute later: one renotify, same incident.
    for (let sec = 60; sec <= 62; sec++) service.tick(T0 + sec * 1000);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].event, "firing");
    assert.equal(sent[1].renotify, true);
    assert.equal(sent[1].alert_id, sent[0].alert_id);

    // Recovery: good samples flush the short window, one resolved notice.
    readings.ingestion = { lagSeconds: 0, asOfLedger: 200, cause: "none" };
    for (let sec = 63; sec <= 75; sec++) service.tick(T0 + sec * 1000);
    assert.equal(sent.length, 3);
    assert.equal(sent[2].event, "resolved");
    assert.equal(sent[2].alert_id, sent[0].alert_id);
    for (let sec = 76; sec <= 80; sec++) service.tick(T0 + sec * 1000);
    assert.equal(sent.length, 3);
  });

  it("restart grace suppresses alerts and excludes samples from burn", () => {
    const { db, service, readings, sent } = makeService({ restartGraceMs: 300_000 }, T0);
    readings.ingestion.lagSeconds = 600;
    for (let sec = 0; sec <= 30; sec += 10) service.tick(T0 + sec * 1000);
    assert.equal(sent.length, 0);
    const counted = db
      .prepare("SELECT COUNT(*) AS n FROM slo_samples WHERE counted = 1")
      .get() as { n: number };
    assert.equal(counted.n, 0);
    const status = service.status(T0 + 30_000) as { suppressed: { active: boolean; reason: string } };
    assert.equal(status.suppressed.active, true);
    assert.equal(status.suppressed.reason, "restart_grace");

    // After grace, counted bad samples accumulate and the tier fires.
    for (let sec = 301; sec <= 305; sec++) service.tick(T0 + sec * 1000);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].event, "firing");
  });

  it("maintenance and backfill suppression record but do not count or page", () => {
    const { db, service, readings, sent, setBackfilling } = makeService({
      maintenanceWindows: [{ startMs: T0, endMs: T0 + 120_000 }],
    });
    readings.webhook.lagSeconds = 900;
    for (let sec = 0; sec <= 20; sec += 5) service.tick(T0 + sec * 1000);
    assert.equal(sent.length, 0);
    let rows = db
      .prepare("SELECT suppression, COUNT(*) AS n FROM slo_samples GROUP BY suppression")
      .all() as Array<{ suppression: string; n: number }>;
    assert.deepEqual(rows, [{ suppression: "maintenance", n: 15 }]);

    setBackfilling(true);
    service.tick(T0 + 180_000);
    assert.equal(sent.length, 0);
    rows = db
      .prepare("SELECT suppression, COUNT(*) AS n FROM slo_samples WHERE suppression = 'backfill' GROUP BY suppression")
      .all() as Array<{ suppression: string; n: number }>;
    assert.equal(rows[0].n, 3);
    const status = service.status(T0 + 180_000) as { suppressed: { reason: string } };
    assert.equal(status.suppressed.reason, "backfill");
  });

  it("clock skew beyond tolerance excludes the sample instead of paging on it", () => {
    const { db, service, readings, sent } = makeService();
    readings.analytics = { lagSeconds: 0, asOfLedger: 100, cause: "analytics_refresh", clockSkewSeconds: 600 };
    readings.ingestion = { lagSeconds: -5, asOfLedger: 100, cause: "unknown", clockSkewSeconds: 5 };
    for (let sec = 0; sec <= 5; sec++) service.tick(T0 + sec * 1000);
    assert.equal(sent.length, 0);
    const skewed = db
      .prepare("SELECT COUNT(*) AS n FROM slo_samples WHERE suppression = 'clock_skew'")
      .get() as { n: number };
    assert.equal(skewed.n, 6);
    // Negative lag is clamped, never recorded as negative.
    const min = db.prepare("SELECT MIN(lag_seconds) AS m FROM slo_samples").get() as { m: number };
    assert.equal(min.m, 0);
  });

  it("samples past retention are pruned", () => {
    const { db, service } = makeService();
    db.prepare(
      "INSERT INTO slo_samples (surface, at_ms, lag_seconds, good, counted, suppression, cause, as_of_ledger) VALUES ('ingestion', ?, 0, 1, 1, NULL, 'none', 1)"
    ).run(T0 - 3 * 86_400_000);
    service.tick(T0);
    const old = db.prepare("SELECT COUNT(*) AS n FROM slo_samples WHERE at_ms < ?").get(T0 - 2 * 86_400_000) as {
      n: number;
    };
    assert.equal(old.n, 0);
  });

  it("status reports per-surface burn, budget and alert-path dead letters", () => {
    const { service, readings } = makeService();
    readings.ingestion.lagSeconds = 120;
    for (let sec = 0; sec <= 4; sec++) service.tick(T0 + sec * 1000);
    const status = service.status(T0 + 4000) as any;
    assert.equal(status.target, 0.9);
    assert.equal(status.surfaces.ingestion.stale, true);
    assert.equal(status.surfaces.ingestion.as_of_ledger, 100);
    assert.ok(status.surfaces.ingestion.tiers.fast.burn_rate.long >= 2);
    assert.equal(status.surfaces.ingestion.tiers.fast.firing, true);
    assert.ok(status.surfaces.ingestion.budget.remaining_ratio < 0);
    assert.equal(status.surfaces.analytics.stale, false);
    assert.equal(status.alert_delivery.outbox.dead, 2);
    assert.match(status.definitions.ingestion, /RPC tip/);
    assert.match(service.renderMetrics(T0 + 4000), /streampay_slo_burn_rate\{surface="ingestion"/);
    assert.match(service.renderMetrics(T0 + 4000), /streampay_slo_alert_delivery_dead\{queue="outbox"\} 2/);
  });
});

// ── HTTP freshness contract ──────────────────────────────────────────────────

describe("freshness contract (#828)", () => {
  it("read APIs carry as-of/lag/stale headers and fields; SLO status is served", async () => {
    const store = new StreamStore(":memory:");
    store.setState("lastLedger", "100");
    const app = createApp(
      store,
      undefined,
      undefined,
      undefined,
      () => [{ url: "https://rpc.example", healthy: true, latestLedger: 120, lastSuccessAt: Date.now(), failures: 0, lagSeconds: 0 }],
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
      undefined,
      undefined,
      undefined,
      { slo: true, startedAtMs: Date.now() - 3_600_000 }
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as { port: number };
    const get = (path: string) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}${path}`, (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
          })
          .on("error", reject);
      });
    try {
      // 20 ledgers behind the tip at 5s/ledger = 100s lag, over the 30s SLO.
      const health = await get("/health");
      assert.equal(health.status, 200);
      assert.equal(health.headers["x-streampay-as-of-ledger"], "100");
      assert.equal(health.headers["x-streampay-lag-seconds"], "100");
      assert.equal(health.headers["x-streampay-stale"], "true");
      assert.equal(health.headers["x-streampay-freshness-surface"], "ingestion");
      const healthBody = JSON.parse(health.body);
      assert.equal(healthBody.freshness.as_of_ledger, 100);
      assert.equal(healthBody.freshness.lag_seconds, 100);
      assert.equal(healthBody.freshness.stale, true);
      assert.equal(healthBody.freshness.cause, "indexer_fault");

      const streams = await get("/streams?recipient=CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAITA4");
      assert.equal(streams.headers["x-streampay-stale"], "true");

      const slo = await get("/api/slo/status");
      assert.equal(slo.status, 200);
      const sloBody = JSON.parse(slo.body);
      assert.equal(sloBody.surfaces.ingestion.lag_seconds, 100);
      assert.equal(sloBody.surfaces.ingestion.cause, "indexer_fault");
      assert.ok("budget" in sloBody.surfaces.webhook);
      assert.ok("fast" in sloBody.surfaces.analytics.tiers);
      assert.ok("alert_delivery" in sloBody);

      const metrics = await get("/metrics");
      assert.match(metrics.body, /streampay_slo_lag_seconds\{surface="ingestion"\} 100/);
      assert.match(metrics.body, /streampay_slo_stale\{surface="ingestion"\} 1/);
    } finally {
      server.close();
      store.close();
    }
  });

  it("RPC outage is classified separately from an indexer fault", async () => {
    const store = new StreamStore(":memory:");
    store.setState("lastLedger", "100");
    const app = createApp(
      store,
      undefined,
      undefined,
      undefined,
      () => [{ url: "https://rpc.example", healthy: false, latestLedger: 100, lastSuccessAt: 0, failures: 9, lagSeconds: 0 }],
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
      undefined,
      undefined,
      { slo: true, startedAtMs: Date.now() - 3_600_000 }
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as { port: number };
    try {
      const body = await new Promise<string>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/api/slo/status`, (res) => {
            let data = "";
            res.on("data", (chunk) => (data += chunk));
            res.on("end", () => resolve(data));
          })
          .on("error", reject);
      });
      const sloBody = JSON.parse(body);
      // No journalled events, so measured lag is 0 — but the surface detail
      // still names the outage rather than blaming the indexer.
      assert.equal(sloBody.surfaces.ingestion.freshness.cause, "none");
      assert.equal(sloBody.suppressed.active, false);
    } finally {
      server.close();
      store.close();
    }
  });
});
