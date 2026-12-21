import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { StreamStore } from "../store.js";
import { createApp } from "../index.js";
import { decodeEvent } from "../decoder.js";
import type { RpcEvent } from "../types.js";
import { OutboxDispatcher } from "../outbox/dispatcher.js";
import { OutboxMetrics } from "../outbox/metrics.js";
import type { OutboxTransport } from "../outbox/transport.js";
import { canonicalizeJson, generateSignatureHeader, verifySignatureHeader } from "../webhooks/hmac.js";
import { loadReportConfig } from "./config.js";
import { generatePeriodSummaryReport, ReportTruncationError, sanitizeReportPayload } from "./generator.js";
import { ReportLinkKeyring, signReportLink, verifyReportLink } from "./links.js";
import { ReportMetrics } from "./metrics.js";
import { idempotencyKeyForPeriod, reportIdForKey, ReportScheduler } from "./scheduler.js";
import { safeDeleteReportFile } from "./store.js";
import {
  DEFAULT_LINK_SKEW_SECONDS,
  DEFAULT_LINK_TTL_SECONDS,
  DEFAULT_REPORT_MAX_BUCKETS,
  DEFAULT_REPORT_MAX_BYTES,
  DEFAULT_REPORT_MAX_FILES,
  GENERIC_LINK_ERROR,
  MAX_LINK_TTL_SECONDS,
  REPORT_EVENT_NAME,
  REPORT_SCHEMA,
  type ReportConfig,
} from "./types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = [
  path.resolve(here, "../../fixtures/events-fixture.json"),
  path.resolve(process.cwd(), "fixtures/events-fixture.json"),
  path.resolve(process.cwd(), "indexer/fixtures/events-fixture.json"),
].find((p) => fs.existsSync(p))!;

const SECRET_A = "placeholder-test-report-secret-alpha-0123456789abcdef";
const SECRET_B = "placeholder-test-report-secret-beta-fedcba9876543210";
const PLACEHOLDER_WALLET = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const PLACEHOLDER_TOKEN_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMDR4";
const PLACEHOLDER_TOKEN_B = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBQ7Q7";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeConfig(overrides: Partial<ReportConfig> = {}): ReportConfig {
  return {
    enabled: true,
    scheduleId: "daily",
    periodMs: 3_600_000,
    tickMs: 60_000,
    baseUrl: "http://127.0.0.1:8787",
    signingSecret: SECRET_A,
    previousSigningSecret: null,
    previousRetireAtMs: null,
    rotationOverlapMs: 86_400_000,
    linkTtlSeconds: DEFAULT_LINK_TTL_SECONDS,
    linkSkewSeconds: DEFAULT_LINK_SKEW_SECONDS,
    storageDir: makeTempDir("streampay-reports-test-"),
    maxFiles: DEFAULT_REPORT_MAX_FILES,
    maxBytes: DEFAULT_REPORT_MAX_BYTES,
    maxBuckets: DEFAULT_REPORT_MAX_BUCKETS,
    ...overrides,
  };
}

function httpRequest(
  baseUrl: string,
  pathname: string,
  method = "GET",
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: unknown }> {
  return new Promise((resolve, reject) => {
    const url = new URL(baseUrl + pathname);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => {
          let json: unknown;
          try {
            json = text.length > 0 ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function startTestServer(app: ReturnType<typeof createApp>): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ── 1. Config & feature-off tests ───────────────────────────────────────────

describe("loadReportConfig", () => {
  it("is disabled by default and requires no env vars when off", () => {
    assert.equal(loadReportConfig({}), null);
    assert.equal(loadReportConfig({ REPORT_ENABLED: "0" }), null);
    assert.equal(loadReportConfig({ REPORT_ENABLED: "false" }), null);
  });

  it("validates required fields and enforces hard TTL cap when enabled", () => {
    assert.throws(
      () => loadReportConfig({ REPORT_ENABLED: "1" }),
      /REPORT_BASE_URL is required/
    );
    assert.throws(
      () => loadReportConfig({ REPORT_ENABLED: "1", REPORT_BASE_URL: "https://indexer.example.com" }),
      /REPORT_SIGNING_SECRET is required/
    );
    assert.throws(
      () =>
        loadReportConfig({
          REPORT_ENABLED: "1",
          REPORT_BASE_URL: "https://indexer.example.com",
          REPORT_SIGNING_SECRET: SECRET_A,
          REPORT_LINK_TTL_SECONDS: String(MAX_LINK_TTL_SECONDS + 1),
        }),
      /REPORT_LINK_TTL_SECONDS must be an integer between 1 and 86400/
    );
    assert.throws(
      () =>
        loadReportConfig({
          REPORT_ENABLED: "1",
          REPORT_BASE_URL: "https://indexer.example.com",
          REPORT_SIGNING_SECRET: SECRET_A,
          REPORT_LINK_SKEW_SECONDS: "301",
        }),
      /REPORT_LINK_SKEW_SECONDS must be an integer between 0 and 300/
    );
  });

  it("defaults REPORT_SIGNING_PREVIOUS_RETIRE_AT to bootTime + overlapMs when omitted", () => {
    const bootMs = Date.parse("2026-06-01T00:00:00Z");
    const cfg = loadReportConfig(
      {
        REPORT_ENABLED: "1",
        REPORT_BASE_URL: "https://indexer.example.com/",
        REPORT_SIGNING_SECRET: SECRET_B,
        REPORT_SIGNING_PREVIOUS_SECRET: SECRET_A,
        REPORT_SIGNING_ROTATION_OVERLAP_MS: "120000",
      },
      bootMs
    );
    assert.ok(cfg);
    assert.equal(cfg.baseUrl, "https://indexer.example.com");
    assert.equal(cfg.previousRetireAtMs, bootMs + 120_000);

    const explicitRetire = "2026-06-02T12:00:00Z";
    const cfgExplicit = loadReportConfig(
      {
        REPORT_ENABLED: "1",
        REPORT_BASE_URL: "https://indexer.example.com",
        REPORT_SIGNING_SECRET: SECRET_B,
        REPORT_SIGNING_PREVIOUS_SECRET: SECRET_A,
        REPORT_SIGNING_PREVIOUS_RETIRE_AT: explicitRetire,
      },
      bootMs
    );
    assert.ok(cfgExplicit);
    assert.equal(cfgExplicit.previousRetireAtMs, Date.parse(explicitRetire));
  });
});

// ── 2. Report generator, determinism, redaction, and truncation refusal ─────

describe("generatePeriodSummaryReport", () => {
  it("produces deterministic, aggregate-only JSON with no address-level fields", () => {
    const store = new StreamStore(":memory:");
    try {
      const fixtureEvents = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as RpcEvent[];
      store.ingestPage(fixtureEvents.map((e) => decodeEvent(e)), "120", 120);
      store.analytics.drain();

      const input = {
        reportId: reportIdForKey("report:daily:1767225600000:1767229200000"),
        scheduleId: "daily",
        periodStartMs: Date.parse("2026-01-01T00:00:00Z"),
        periodEndMs: Date.parse("2026-01-01T01:00:00Z"),
        generatedAtMs: Date.parse("2026-01-01T01:00:05Z"),
      };
      const first = generatePeriodSummaryReport(store.analytics, input);
      const second = generatePeriodSummaryReport(store.analytics, input);

      assert.equal(first.json, second.json);
      assert.equal(first.report.schema, REPORT_SCHEMA);
      assert.equal(first.report.period_totals.asset_count, 1);
      assert.equal(first.report.period_totals.streams_created, "1");
      assert.equal(first.report.period_totals.withdrawals, "1");
      assert.equal(first.report.period_totals.cancellations, "1");
      assert.equal(first.report.cumulative_totals.asset_count, 1);
      // No address-level fields (sender/recipient) appear anywhere in the serialized report.
      assert.equal(first.json.includes('"sender"'), false);
      assert.equal(first.json.includes('"recipient"'), false);
    } finally {
      store.close();
    }
  });

  it("applies redaction.ts defense-in-depth if any address-level value appears", () => {
    const sanitized = sanitizeReportPayload({
      asset: PLACEHOLDER_TOKEN_A,
      sender: PLACEHOLDER_WALLET,
      nested: { note: PLACEHOLDER_WALLET },
    });
    assert.equal(sanitized.asset, PLACEHOLDER_TOKEN_A);
    assert.equal(sanitized.sender, `${PLACEHOLDER_WALLET.slice(0, 8)}...`);
    assert.equal(sanitized.nested.note, `${PLACEHOLDER_WALLET.slice(0, 8)}...`);
  });

  it("refuses to produce a silently truncated report when period buckets exceed maxBuckets", () => {
    const store = new StreamStore(":memory:");
    try {
      // Seed 3 distinct accrual buckets in the same period.
      const insertBucket = store.db.prepare(
        `INSERT INTO analytics_accrual_buckets
         (token, bucket_start_ms, funded, claimed, settled, refunded, streams_created, cancellations, withdrawals, updated_seq)
         VALUES (?, ?, '100', '0', '0', '0', '1', '0', '0', 1)`
      );
      const baseMs = Date.parse("2026-02-01T00:00:00Z");
      insertBucket.run(PLACEHOLDER_TOKEN_A, baseMs);
      insertBucket.run(PLACEHOLDER_TOKEN_B, baseMs);
      insertBucket.run(PLACEHOLDER_TOKEN_A, baseMs + 3_600_000);

      assert.throws(
        () =>
          generatePeriodSummaryReport(store.analytics, {
            reportId: reportIdForKey("report:daily:trunc"),
            scheduleId: "daily",
            periodStartMs: baseMs,
            periodEndMs: baseMs + 7_200_000,
            generatedAtMs: baseMs + 7_200_000,
            maxBuckets: 2,
          }),
        ReportTruncationError
      );

      // Verify scheduler fails closed on truncation: no file, no outbox event, logged & counted.
      const errors: string[] = [];
      const cfg = makeConfig({ maxBuckets: 2 });
      const metrics = new ReportMetrics();
      const scheduler = new ReportScheduler({
        config: cfg,
        analytics: store.analytics,
        outbox: store.outbox,
        reports: store.reports,
        keyring: new ReportLinkKeyring({ currentSecret: SECRET_A }),
        metrics,
        logError: (msg) => errors.push(msg),
      });
      const result = scheduler.runForPeriod(baseMs, baseMs + 7_200_000, baseMs + 7_200_000);
      assert.equal(result.outcome, "failed");
      assert.equal(metrics.snapshot().runs.failed, 1);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /maxBuckets/);
      assert.equal(fs.readdirSync(cfg.storageDir).length, 0);
      assert.equal(store.outbox.stats().events, 0);
    } finally {
      store.close();
    }
  });
});

// ── 3. Signed expiring links, skew, rotation, and identical generic 403 ─────

describe("signed expiring links and download endpoint", () => {
  it("verifies valid, expired, tampered, wrong-report, malformed, boundary, skew, and rotation cases with identical 403 body", async () => {
    const store = new StreamStore(":memory:");
    const cfg = makeConfig({ linkTtlSeconds: 600, linkSkewSeconds: 30 });
    const metrics = new ReportMetrics();
    let nowMs = Date.parse("2026-03-01T12:00:00Z");
    const keyring = new ReportLinkKeyring({ currentSecret: SECRET_A, overlapMs: 1_800_000 });

    const scheduler = new ReportScheduler({
      config: cfg,
      analytics: store.analytics,
      outbox: store.outbox,
      reports: store.reports,
      keyring,
      metrics,
      now: () => nowMs,
    });

    const pStart = Date.parse("2026-03-01T10:00:00Z");
    const pEnd = Date.parse("2026-03-01T11:00:00Z");
    const generated = scheduler.runForPeriod(pStart, pEnd, nowMs);
    assert.equal(generated.outcome, "generated");
    assert.ok(generated.downloadUrl);

    // Generate a second report to test wrong-report-id replay.
    const generated2 = scheduler.runForPeriod(pStart - 3_600_000, pStart, nowMs);
    assert.equal(generated2.outcome, "generated");

    let skewSeconds = 30;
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
      undefined,
      {
        store: store.reports,
        keyring,
        metrics,
        storageDir: cfg.storageDir,
        get skewSeconds() {
          return skewSeconds;
        },
        now: () => nowMs,
      }
    );
    const srv = await startTestServer(app);
    try {
      const validUrl = new URL(generated.downloadUrl);
      const validPath = validUrl.pathname + validUrl.search;
      const exp = validUrl.searchParams.get("exp")!;
      const kid = validUrl.searchParams.get("kid")!;
      const sig = validUrl.searchParams.get("sig")!;

      // 1) Valid link downloads exact report
      const okRes = await httpRequest(srv.baseUrl, validPath);
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers["cache-control"], "no-store");
      assert.equal((okRes.json as { report_id: string }).report_id, generated.reportId);

      // Collect every failure response and assert identical status (403) & body.
      const expectedErrorBody = JSON.stringify(GENERIC_LINK_ERROR);
      const assertGenericReject = async (label: string, reqPath: string) => {
        const res = await httpRequest(srv.baseUrl, reqPath);
        assert.equal(res.status, 403, `${label}: expected status 403, got ${res.status}`);
        assert.equal(res.text, expectedErrorBody, `${label}: response body drifted from generic error`);
      };

      // 2) Tampered signature
      const badSig = (sig[0] === "a" ? "b" : "a") + sig.slice(1);
      await assertGenericReject("tampered sig", `/api/reports/${generated.reportId}/download?exp=${exp}&kid=${kid}&sig=${badSig}`);

      // 3) Tampered expiry
      await assertGenericReject("tampered exp", `/api/reports/${generated.reportId}/download?exp=${Number(exp) + 60}&kid=${kid}&sig=${sig}`);

      // 4) Wrong report id (valid signature from report 1 applied to report 2)
      await assertGenericReject("wrong report id", `/api/reports/${generated2.reportId}/download?exp=${exp}&kid=${kid}&sig=${sig}`);

      // 5) Malformed inputs & path traversal attempt
      await assertGenericReject("missing params", `/api/reports/${generated.reportId}/download`);
      await assertGenericReject("bad reportId format", `/api/reports/not-a-valid-id/download?exp=${exp}&kid=${kid}&sig=${sig}`);
      await assertGenericReject("path traversal", `/api/reports/..%2F..%2Fetc%2Fpasswd/download?exp=${exp}&kid=${kid}&sig=${sig}`);
      await assertGenericReject("non-numeric exp", `/api/reports/${generated.reportId}/download?exp=abc&kid=${kid}&sig=${sig}`);
      await assertGenericReject("malformed kid", `/api/reports/${generated.reportId}/download?exp=${exp}&kid=zzz&sig=${sig}`);
      await assertGenericReject("malformed sig", `/api/reports/${generated.reportId}/download?exp=${exp}&kid=${kid}&sig=short`);

      // 6) Non-existent report with valid signature
      const ghostId = reportIdForKey("report:daily:nonexistent");
      const ghostLink = signReportLink({
        baseUrl: srv.baseUrl,
        reportId: ghostId,
        ttlSeconds: 600,
        keyring,
        nowMs,
      });
      const ghostUrl = new URL(ghostLink.url);
      await assertGenericReject("missing report", ghostUrl.pathname + ghostUrl.search);

      // 7) Strict boundary: skew = 0, nowSec === exp - 1 succeeds, nowSec === exp fails
      skewSeconds = 0;
      const expMs = Number(exp) * 1000;
      nowMs = expMs - 1000;
      assert.equal((await httpRequest(srv.baseUrl, validPath)).status, 200);
      nowMs = expMs;
      await assertGenericReject("exact expiry boundary (strict)", validPath);

      // 8) Skew leeway: skew = 30, exp + 29s succeeds, exp + 30s fails
      skewSeconds = 30;
      nowMs = expMs + 29_000;
      assert.equal((await httpRequest(srv.baseUrl, validPath)).status, 200);
      nowMs = expMs + 30_000;
      await assertGenericReject("past skew leeway", validPath);

      // 9) Secret rotation: old key accepted during overlap, rejected with identical 403 after overlap
      nowMs = Date.parse("2026-03-01T12:01:00Z");
      const rotation = keyring.rotate(SECRET_B, nowMs);
      // Old link signed with SECRET_A is still valid inside overlap window
      assert.equal((await httpRequest(srv.baseUrl, validPath)).status, 200);

      // Mint a fresh long-lived link with SECRET_A (still unexpired after overlap ends)
      const oldKeyOnly = new ReportLinkKeyring({ currentSecret: SECRET_A });
      const longLinkOldKey = signReportLink({
        baseUrl: srv.baseUrl,
        reportId: generated.reportId,
        ttlSeconds: 3600,
        keyring: oldKeyOnly,
        nowMs,
      });
      const longOldUrl = new URL(longLinkOldKey.url);
      const longOldPath = longOldUrl.pathname + longOldUrl.search;

      // Advance past rotation overlap window (retireAtMs) while report & link are not yet expired
      // Update record expiry in DB so only key retirement is tested here
      store.db
        .prepare("UPDATE scheduled_reports SET expires_at_ms = ? WHERE report_id = ?")
        .run(rotation.previousRetireAtMs + 3_600_000, generated.reportId);

      nowMs = rotation.previousRetireAtMs - 1000;
      assert.equal((await httpRequest(srv.baseUrl, longOldPath)).status, 200);

      nowMs = rotation.previousRetireAtMs;
      await assertGenericReject("retired previous key", longOldPath);

      // Unit-level verification agrees
      assert.equal(
        verifyReportLink({
          reportId: generated.reportId,
          exp: longOldUrl.searchParams.get("exp"),
          kid: longOldUrl.searchParams.get("kid"),
          sig: longOldUrl.searchParams.get("sig"),
          keyring,
          nowMs,
          skewSeconds: 30,
        }).valid,
        false
      );
    } finally {
      await srv.close();
      store.close();
    }
  });
});

// ── 4. Scoped API-key exemption boundary ────────────────────────────────────

describe("scoped API key middleware boundary for /api/reports/*", () => {
  it("exempts only GET /api/reports/:reportId/download and requires a key for any other /api/reports/* route", async () => {
    const store = new StreamStore(":memory:");
    const cfg = makeConfig();
    const keyring = new ReportLinkKeyring({ currentSecret: SECRET_A });
    const metrics = new ReportMetrics();
    const nowMs = Date.parse("2026-04-01T01:00:00Z");

    const scheduler = new ReportScheduler({
      config: cfg,
      analytics: store.analytics,
      outbox: store.outbox,
      reports: store.reports,
      keyring,
      metrics,
      now: () => nowMs,
    });
    const generated = scheduler.runForPeriod(
      Date.parse("2026-04-01T00:00:00Z"),
      Date.parse("2026-04-01T01:00:00Z"),
      nowMs
    );
    assert.equal(generated.outcome, "generated");
    const dlUrl = new URL(generated.downloadUrl!);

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
      { enabled: true, adminToken: "placeholder-admin-token-for-test" },
      undefined,
      undefined,
      {
        store: store.reports,
        keyring,
        metrics,
        storageDir: cfg.storageDir,
        skewSeconds: 30,
        now: () => nowMs,
      }
    );
    const srv = await startTestServer(app);
    try {
      // Exact GET /api/reports/:reportId/download works without an API key
      const dlOk = await httpRequest(srv.baseUrl, dlUrl.pathname + dlUrl.search);
      assert.equal(dlOk.status, 200);

      // Invalid signature on GET /api/reports/:reportId/download hits the route (403), not API-key 401
      const dlBad = await httpRequest(srv.baseUrl, `/api/reports/${generated.reportId}/download?exp=1&kid=0000000000000000&sig=${"0".repeat(64)}`);
      assert.equal(dlBad.status, 403);

      // Any other /api/reports/* path or method MUST require an API key (401)
      for (const [method, testPath] of [
        ["GET", "/api/reports"],
        ["GET", `/api/reports/${generated.reportId}`],
        ["GET", `/api/reports/${generated.reportId}/metadata`],
        ["GET", `/api/reports/${generated.reportId}/download/extra`],
        ["POST", `/api/reports/${generated.reportId}/download`],
      ] as const) {
        const res = await httpRequest(srv.baseUrl, testPath, method);
        assert.equal(res.status, 401, `${method} ${testPath} should require API key (401), got ${res.status}`);
      }
    } finally {
      await srv.close();
      store.close();
    }
  });
});

// ── 5. Schedule idempotency & mid-run failure handling ──────────────────────

describe("ReportScheduler idempotency and failure handling", () => {
  it("creates only one report and one outbox delivery when run twice for the same period", () => {
    const store = new StreamStore(":memory:");
    try {
      store.outbox.createConsumer({
        id: "ops-hook",
        kind: "push",
        url: "https://ops.example.invalid/reports",
        secret: "placeholder-consumer-secret-0123456789",
      });
      const cfg = makeConfig();
      const keyring = new ReportLinkKeyring({ currentSecret: SECRET_A });
      const metrics = new ReportMetrics();
      const nowMs = Date.parse("2026-05-01T02:05:00Z");

      const sched1 = new ReportScheduler({
        config: cfg,
        analytics: store.analytics,
        outbox: store.outbox,
        reports: store.reports,
        keyring,
        metrics,
        now: () => nowMs,
      });
      const tick1 = sched1.tick(nowMs);
      assert.equal(tick1?.run?.outcome, "generated");

      // Simulate restart / overlapping second scheduler instance for the same period
      const sched2 = new ReportScheduler({
        config: cfg,
        analytics: store.analytics,
        outbox: store.outbox,
        reports: store.reports,
        keyring,
        metrics,
        now: () => nowMs + 10_000,
      });
      const tick2 = sched2.tick(nowMs + 10_000);
      assert.equal(tick2?.run?.outcome, "skipped_duplicate");
      assert.equal(tick2?.run?.reportId, tick1?.run?.reportId);

      assert.equal(store.reports.listActive().length, 1);
      assert.equal(fs.readdirSync(cfg.storageDir).length, 1);
      assert.equal(store.outbox.stats().events, 1);
      assert.equal(store.outbox.listIntents({ consumerId: "ops-hook", limit: 10 }).length, 1);
      assert.equal(metrics.snapshot().runs.generated, 1);
      assert.equal(metrics.snapshot().runs.skipped_duplicate, 1);
    } finally {
      store.close();
    }
  });

  it("handles mid-run generation failure without delivering a link or leaving partial files, and next run succeeds", () => {
    const store = new StreamStore(":memory:");
    try {
      store.outbox.createConsumer({
        id: "ops-hook",
        kind: "push",
        url: "https://ops.example.invalid/reports",
        secret: "placeholder-consumer-secret-0123456789",
      });
      const cfg = makeConfig();
      const keyring = new ReportLinkKeyring({ currentSecret: SECRET_A });
      const metrics = new ReportMetrics();
      const logs: string[] = [];
      let shouldFail = true;

      const scheduler = new ReportScheduler({
        config: cfg,
        analytics: store.analytics,
        outbox: store.outbox,
        reports: store.reports,
        keyring,
        metrics,
        logError: (msg) => logs.push(msg),
        generate: (analytics, input) => {
          if (shouldFail) throw new Error("simulated mid-run database failure");
          return generatePeriodSummaryReport(analytics, input);
        },
      });

      const pStart = Date.parse("2026-05-02T00:00:00Z");
      const pEnd = Date.parse("2026-05-02T01:00:00Z");
      const failed = scheduler.runForPeriod(pStart, pEnd, pEnd + 5000);
      assert.equal(failed.outcome, "failed");
      assert.equal(logs.length, 1);
      assert.equal(metrics.snapshot().runs.failed, 1);
      assert.equal(store.outbox.stats().events, 0);
      assert.equal(store.reports.listActive().length, 0);
      assert.equal(fs.readdirSync(cfg.storageDir).length, 0);

      // Next run succeeds cleanly
      shouldFail = false;
      const recovered = scheduler.runForPeriod(pStart, pEnd, pEnd + 10_000);
      assert.equal(recovered.outcome, "generated");
      assert.equal(metrics.snapshot().runs.generated, 1);
      assert.equal(store.outbox.stats().events, 1);
      assert.equal(store.reports.listActive().length, 1);
      assert.equal(fs.readdirSync(cfg.storageDir).length, 1);
    } finally {
      store.close();
    }
  });
});

// ── 6. Retention & directory containment ────────────────────────────────────

describe("retention and storage bounds", () => {
  it("deletes expired files, enforces maxFiles/maxBytes caps, and never touches outside or non-report files", () => {
    const store = new StreamStore(":memory:");
    const parentDir = makeTempDir("streampay-retention-parent-");
    const reportDir = path.join(parentDir, "reports");
    fs.mkdirSync(reportDir, { recursive: true });
    const outsideFile = path.join(parentDir, "keep-outside.txt");
    const nonReportFile = path.join(reportDir, "operator-notes.txt");
    fs.writeFileSync(outsideFile, "do not delete");
    fs.writeFileSync(nonReportFile, "also do not delete");

    try {
      const cfg = makeConfig({
        storageDir: reportDir,
        linkTtlSeconds: 600,
        linkSkewSeconds: 30,
        maxFiles: 2,
        maxBytes: 50 * 1024 * 1024,
      });
      const keyring = new ReportLinkKeyring({ currentSecret: SECRET_A });
      const metrics = new ReportMetrics();
      const scheduler = new ReportScheduler({
        config: cfg,
        analytics: store.analytics,
        outbox: store.outbox,
        reports: store.reports,
        keyring,
        metrics,
      });

      const t0 = Date.parse("2026-06-01T00:00:00Z");
      // Generate 3 reports at t0, t0+1s, t0+2s
      const r1 = scheduler.runForPeriod(t0 - 3 * 3_600_000, t0 - 2 * 3_600_000, t0);
      const r2 = scheduler.runForPeriod(t0 - 2 * 3_600_000, t0 - 1 * 3_600_000, t0 + 1_000);
      const r3 = scheduler.runForPeriod(t0 - 1 * 3_600_000, t0, t0 + 2_000);
      assert.equal(r1.outcome, "generated");
      assert.equal(r2.outcome, "generated");
      assert.equal(r3.outcome, "generated");

      // Enforce maxFiles = 2 -> oldest (r1) deleted
      const capSummary = scheduler.enforceRetention(t0 + 5_000);
      assert.equal(capSummary.capDeleted, 1);
      assert.equal(capSummary.remainingFiles, 2);
      assert.equal(fs.existsSync(path.join(reportDir, `${r1.reportId}.json`)), false);
      assert.equal(fs.existsSync(path.join(reportDir, `${r2.reportId}.json`)), true);
      assert.equal(fs.existsSync(path.join(reportDir, `${r3.reportId}.json`)), true);

      // Advance past expiry + skew -> r2 and r3 deleted
      const expSummary = scheduler.enforceRetention(t0 + (600 + 30 + 10) * 1000);
      assert.equal(expSummary.expiredDeleted, 2);
      assert.equal(expSummary.remainingFiles, 0);
      assert.equal(fs.existsSync(path.join(reportDir, `${r2.reportId}.json`)), false);
      assert.equal(fs.existsSync(path.join(reportDir, `${r3.reportId}.json`)), false);

      // Path traversal / outside-file deletion attempts are refused
      assert.equal(safeDeleteReportFile(reportDir, "../keep-outside.txt"), false);
      assert.equal(safeDeleteReportFile(reportDir, "operator-notes.txt"), false);
      assert.equal(fs.existsSync(outsideFile), true);
      assert.equal(fs.existsSync(nonReportFile), true);

      // Byte cap test: maxBytes smaller than 2 reports keeps only 1
      const smallCfg = makeConfig({
        storageDir: reportDir,
        maxFiles: 10,
        maxBytes: (r1.sizeBytes ?? 500) + 10,
      });
      const smallSched = new ReportScheduler({
        config: smallCfg,
        analytics: store.analytics,
        outbox: store.outbox,
        reports: store.reports,
        keyring,
        metrics,
      });
      const t1 = t0 + 10_000_000;
      const b1 = smallSched.runForPeriod(t1 - 2 * 3_600_000, t1 - 3_600_000, t1);
      const b2 = smallSched.runForPeriod(t1 - 3_600_000, t1, t1 + 1_000);
      assert.equal(b1.outcome, "generated");
      assert.equal(b2.outcome, "generated");
      const byteCap = smallSched.enforceRetention(t1 + 2_000);
      assert.equal(byteCap.capDeleted, 1);
      assert.equal(byteCap.remainingFiles, 1);
      assert.equal(fs.existsSync(path.join(reportDir, `${b1.reportId}.json`)), false);
      assert.equal(fs.existsSync(path.join(reportDir, `${b2.reportId}.json`)), true);
    } finally {
      store.close();
    }
  });
});

// ── 7. Feature off exposes no endpoint ──────────────────────────────────────

describe("feature disabled by default", () => {
  it("does not expose /api/reports/:reportId/download when reportsApi is not configured", async () => {
    const store = new StreamStore(":memory:");
    const app = createApp(store);
    const srv = await startTestServer(app);
    try {
      const res = await httpRequest(
        srv.baseUrl,
        "/api/reports/rpt_000000000000000000000000/download?exp=9999999999&kid=0000000000000000&sig=" + "0".repeat(64)
      );
      assert.equal(res.status, 404);
    } finally {
      await srv.close();
      store.close();
    }
  });
});

// ── 8. End-to-end integration test ──────────────────────────────────────────

describe("scheduled report end-to-end integration", () => {
  it("generates report from fixture events, delivers HMAC-signed link via outbox, and downloads exact matching content", async () => {
    const store = new StreamStore(":memory:");
    const storageDir = makeTempDir("streampay-e2e-reports-");
    const consumerSecret = "placeholder-outbox-consumer-hmac-secret-0123456789";

    const fixtureEvents = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as RpcEvent[];
    store.ingestPage(fixtureEvents.map((e) => decodeEvent(e)), "120", 120);
    store.analytics.drain();

    // Register push consumer AFTER fixture ingestion so only the report event is queued for it.
    store.outbox.createConsumer({
      id: "operator-reports",
      kind: "push",
      url: "https://operator.example.invalid/hooks/reports",
      secret: consumerSecret,
    });

    const nowMs = Date.parse("2026-01-01T01:05:00Z");
    const keyring = new ReportLinkKeyring({ currentSecret: SECRET_A });
    const reportMetrics = new ReportMetrics();
    const outboxMetrics = new OutboxMetrics();

    const app = createApp(
      store,
      undefined,
      undefined,
      outboxMetrics,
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
      {
        store: store.reports,
        keyring,
        metrics: reportMetrics,
        storageDir,
        skewSeconds: 30,
        now: () => nowMs,
      }
    );
    const srv = await startTestServer(app);

    try {
      const cfg = makeConfig({
        baseUrl: srv.baseUrl,
        storageDir,
        periodMs: 3_600_000,
      });
      const scheduler = new ReportScheduler({
        config: cfg,
        analytics: store.analytics,
        outbox: store.outbox,
        reports: store.reports,
        keyring,
        metrics: reportMetrics,
        now: () => nowMs,
      });

      // Run scheduler tick -> generates report for [2026-01-01T00:00:00Z, 2026-01-01T01:00:00Z)
      const tickResult = scheduler.tick(nowMs);
      assert.equal(tickResult?.run?.outcome, "generated");

      // Drain outbox via an in-memory push transport using the exact same HMAC signing as httpPushTransport
      const delivered: Array<{
        body: string;
        signatureHeader: string;
        idempotencyKey: string;
        eventName: string;
        payload: Record<string, unknown>;
      }> = [];
      const transport: OutboxTransport = async (intent, consumer) => {
        const envelope = {
          delivery_id: intent.idempotency_key,
          event_id: intent.event_id,
          event_type: intent.name,
          stream_id: intent.stream_id,
          seq: intent.event_seq,
          ledger: intent.ledger,
          timestamp: Math.floor(Date.now() / 1000),
          payload: intent.payload,
        };
        const body = canonicalizeJson(envelope);
        const signatureHeader = generateSignatureHeader(consumer.secret!, envelope.timestamp, body);
        delivered.push({
          body,
          signatureHeader,
          idempotencyKey: intent.idempotency_key,
          eventName: intent.name,
          payload: intent.payload,
        });
        return { ok: true, status: 200 };
      };

      const dispatcher = new OutboxDispatcher(store.outbox, transport, outboxMetrics);
      const drainReport = await dispatcher.drainAll();
      assert.equal(drainReport.delivered, 1);
      assert.equal(delivered.length, 1);

      const delivery = delivered[0]!;
      assert.equal(delivery.eventName, REPORT_EVENT_NAME);
      assert.equal(
        delivery.idempotencyKey,
        `operator-reports:${idempotencyKeyForPeriod("daily", Date.parse("2026-01-01T00:00:00Z"), Date.parse("2026-01-01T01:00:00Z"))}`
      );

      // Verify outbox webhook HMAC signature
      const sigCheck = verifySignatureHeader(delivery.signatureHeader, consumerSecret, delivery.body);
      assert.equal(sigCheck.valid, true);

      // Download the report from the delivered signed link
      const downloadUrl = new URL(String(delivery.payload.download_url));
      const response = await httpRequest(srv.baseUrl, downloadUrl.pathname + downloadUrl.search);
      assert.equal(response.status, 200);
      assert.match(String(response.headers["content-type"]), /application\/json/);

      // Assert exact match against deterministically regenerated report
      const expected = generatePeriodSummaryReport(store.analytics, {
        reportId: String(delivery.payload.report_id),
        scheduleId: "daily",
        periodStartMs: Date.parse("2026-01-01T00:00:00Z"),
        periodEndMs: Date.parse("2026-01-01T01:00:00Z"),
        generatedAtMs: nowMs,
      });
      assert.equal(response.text, expected.json);
      assert.deepEqual(response.json, expected.report);

      // Metrics endpoint exposes report metrics
      const metricsRes = await httpRequest(srv.baseUrl, "/metrics");
      assert.equal(metricsRes.status, 200);
      assert.match(metricsRes.text, /streampay_reports_runs_total\{outcome="generated"\} 1/);
      assert.match(metricsRes.text, /streampay_reports_downloads_total\{outcome="served"\} 1/);
    } finally {
      await srv.close();
      store.close();
    }
  });
});
