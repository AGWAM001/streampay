import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { createApp } from "../index.js";
import type { DecodedEvent, EventValue } from "../types.js";
import { StreamStore } from "../store.js";
import { AnalyticsMetrics } from "./metrics.js";
import { AnalyticsRefresher } from "./refresh.js";
import { PAYROLL_EXPORT_SCHEMA } from "./payroll-runs.js";

const BASE_SEC = 1_767_225_600;
const BASE_MS = BASE_SEC * 1000;
const SENDER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const RECIPIENT = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const TOKEN_X = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const TOKEN_Y = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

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
  // Stream 1 (token X): deposit 10,000 over 1,000s => 10/s, top-up +1,000 at 100s,
  // claim 1,000 at 200s, cancel at 400s splitting 3,000 recipient / 7,000 sender.
  store.ingest(
    event("s1-create", "stream_created", 10, 10, {
      sender: SENDER,
      recipient: RECIPIENT,
      token: TOKEN_X,
      deposit: 10_000n,
      start_time: BigInt(BASE_SEC),
      end_time: BigInt(BASE_SEC + 1_000),
      cancelable: true,
    }, "1"),
  );
  // Stream 2 (token Y): deposit 5,000 over 500s, paused at 150s, resumed at 250s
  // with end shifted by 100s to 600s.
  store.ingest(
    event("s2-create", "stream_created", 11, 12, {
      sender: SENDER,
      recipient: RECIPIENT,
      token: TOKEN_Y,
      deposit: 5_000n,
      start_time: BigInt(BASE_SEC),
      end_time: BigInt(BASE_SEC + 500),
      cancelable: true,
    }, "2"),
  );
  store.ingest(
    event("s1-topup", "stream_topped_up", 12, 100, {
      sender: SENDER,
      amount: 1_000n,
      new_deposit: 11_000n,
    }, "1"),
  );
  store.ingest(
    event("s2-pause", "stream_paused", 13, 150, {
      paused_at: BigInt(BASE_SEC + 150),
    }, "2"),
  );
  store.ingest(
    event("s1-withdraw", "withdrawn", 14, 200, {
      recipient: RECIPIENT,
      amount: 1_000n,
      withdrawn_total: 1_000n,
    }, "1"),
  );
  store.ingest(
    event("s2-resume", "stream_resumed", 15, 250, {
      new_end_time: BigInt(BASE_SEC + 600),
    }, "2"),
  );
  store.ingest(
    event("s1-cancel", "stream_cancelled", 16, 400, {
      cancelled_by: SENDER,
      sender_amount: 7_000n,
      recipient_amount: 3_000n,
    }, "1"),
  );
}

test("payroll run summary keeps tokens separate, honours pauses, cancellations and reassignments", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  seed(store);
  const payroll = store.payroll;
  payroll.createRun({ sender: SENDER, name: "January payroll", id: "run-jan" });
  payroll.createCostCentre({ sender: SENDER, code: "ENG", name: "Engineering", id: "cc-eng" });
  payroll.createCostCentre({ sender: SENDER, code: "OPS", name: "Operations", id: "cc-ops" });
  payroll.assignStream({
    sender: SENDER,
    streamId: "1",
    runId: "run-jan",
    costCentreId: "cc-eng",
    effectiveFromMs: BASE_MS,
  });
  payroll.assignStream({
    sender: SENDER,
    streamId: "2",
    runId: "run-jan",
    costCentreId: "cc-eng",
    effectiveFromMs: BASE_MS,
  });
  // Mid-period reassignment is effective from its timestamp; periods ending
  // before it keep the old centre, periods ending after it use the new one.
  payroll.assignStream({
    sender: SENDER,
    streamId: "2",
    runId: "run-jan",
    costCentreId: "cc-ops",
    effectiveFromMs: BASE_MS + 500_000,
  });

  const summary = payroll.runSummary({
    sender: SENDER,
    runId: "run-jan",
    fromMs: BASE_MS,
    toMs: BASE_MS + 600_000,
  });
  assert.equal(summary.schema_version, "streampay.payroll-analytics/v1");
  assert.equal(summary.tokens.length, 2, "tokens are never summed together");
  const x = summary.tokens.find((row) => row.token === TOKEN_X)!;
  const y = summary.tokens.find((row) => row.token === TOKEN_Y)!;

  assert.equal(x.headcount, 1);
  assert.equal(x.funded_lifetime, "11000");
  assert.equal(x.claimed_lifetime, "1000");
  assert.equal(x.settled_lifetime, "3000");
  assert.equal(x.refunded_lifetime, "7000");
  assert.equal(x.remaining_liability, "0");
  assert.equal(x.scheduled_accrual_in_period, "4000");
  assert.equal(x.claimed_in_period, "1000");
  assert.equal(x.settled_in_period, "3000");
  assert.equal(x.variance, "0");
  assert.equal(x.cancelled_in_period, 1);
  assert.equal(x.topped_up_in_period, "1000");

  assert.equal(y.headcount, 1);
  assert.equal(y.funded_lifetime, "5000");
  assert.equal(y.claimed_in_period, "0");
  // Paused 150-250s and end shifted to 600s: the schedule releases all 5,000
  // over 500 active seconds, none of it phantom accrual during the pause.
  assert.equal(y.scheduled_accrual_in_period, "5000");
  assert.equal(y.unclaimed_at_end, "5000");
  assert.equal(y.variance, "5000");
  assert.equal(y.pauses_ms_in_period, 100_000);

  // Historical rule: a period ending before the reassignment keeps cc-eng.
  const early = payroll.centreBreakdown({
    sender: SENDER,
    runId: "run-jan",
    fromMs: BASE_MS,
    toMs: BASE_MS + 400_000,
  });
  const earlyY = early.centres.find((row) => row.token === TOKEN_Y);
  assert.equal(earlyY?.cost_centre_id, "cc-eng");
  const late = payroll.centreBreakdown({
    sender: SENDER,
    runId: "run-jan",
    fromMs: BASE_MS,
    toMs: BASE_MS + 600_000,
  });
  assert.equal(late.centres.find((row) => row.token === TOKEN_Y)?.cost_centre_id, "cc-ops");
  assert.equal(late.centres.find((row) => row.token === TOKEN_X)?.cost_centre_id, "cc-eng");

  const variance = payroll.forecastVsActual({
    sender: SENDER,
    runId: "run-jan",
    fromMs: BASE_MS,
    toMs: BASE_MS + 600_000,
  });
  const yVariance = variance.tokens.find((row) => row.token === TOKEN_Y)!;
  assert.equal(yVariance.scheduled_accrual, "5000");
  assert.equal(yVariance.explanation.pauses_ms, 100_000);
  assert.ok(BigInt(yVariance.nominal_naive_projection) >= 0n);

  // Determinism: rebuilding the fact projection yields identical rows.
  payroll.refresh();
  store.facts.rebuild();
  const again = payroll.runSummary({
    sender: SENDER,
    runId: "run-jan",
    fromMs: BASE_MS,
    toMs: BASE_MS + 600_000,
  });
  assert.deepEqual(again.tokens, summary.tokens);

  const csv = payroll.runSummaryCsv(summary);
  const [header, first] = csv.trim().split("\n");
  assert.ok(header?.startsWith("schema_version,sender,run_id,from_ms,to_ms,as_of_ms,token,headcount"));
  assert.ok(first?.startsWith(`${PAYROLL_EXPORT_SCHEMA},${SENDER},run-jan,`));

  assert.throws(
    () => payroll.assignStream({
      sender: "Gother",
      streamId: "1",
      runId: "run-jan",
      effectiveFromMs: BASE_MS,
    }),
    /does not belong/,
  );
});

test("payroll API is authenticated, sender-scoped and exports CSV/JSON", async (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  seed(store);
  store.payroll.createRun({ sender: SENDER, name: "January", id: "run-api" });
  store.payroll.assignStream({
    sender: SENDER,
    streamId: "1",
    runId: "run-api",
    costCentreId: null,
    effectiveFromMs: BASE_MS,
  });
  const metrics = new AnalyticsMetrics();
  const refresher = new AnalyticsRefresher(store.analytics, metrics);
  const addressOwners = { [SENDER]: "tenant-a" };
  const tenantKey = store.apiKeys.createKey(
    { tenantId: "tenant-a", name: "payroll read", scopes: ["analytics:read"] },
    "test",
    Date.now(),
  );
  const otherKey = store.apiKeys.createKey(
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
      refresher,
      metrics,
      payroll: store.payroll,
      addressOwners,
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
  const headers = { "x-api-key": tenantKey.plaintext, "content-type": "application/json" };

  assert.equal((await fetch(`${base}/api/analytics/payroll/runs?sender=${SENDER}`)).status, 401);
  const runs = await fetch(`${base}/api/analytics/payroll/runs?sender=${SENDER}`, { headers });
  assert.equal(runs.status, 200);
  assert.equal((await runs.json()).runs.length, 1);

  const summary = await fetch(
    `${base}/api/analytics/payroll/runs/run-api/summary?sender=${SENDER}&from_ms=${BASE_MS}&to_ms=${BASE_MS + 600_000}`,
    { headers },
  );
  assert.equal(summary.status, 200);
  const body = await summary.json();
  assert.equal(body.schema_version, "streampay.payroll-run-export/v1");
  assert.equal(body.watermark.last_seq > 0, true);
  assert.equal(body.tokens.length, 1);

  const csv = await fetch(
    `${base}/api/analytics/payroll/runs/run-api/summary?sender=${SENDER}&from_ms=${BASE_MS}&to_ms=${BASE_MS + 600_000}&format=csv`,
    { headers },
  );
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get("x-analytics-schema"), PAYROLL_EXPORT_SCHEMA);
  assert.match(await csv.text(), /^schema_version,sender,run_id,/);

  const forbidden = await fetch(
    `${base}/api/analytics/payroll/runs/run-api/summary?sender=Gother&from_ms=${BASE_MS}&to_ms=${BASE_MS + 600_000}`,
    { headers },
  );
  assert.equal(forbidden.status, 403);
  const otherTenant = await fetch(`${base}/api/analytics/payroll/runs?sender=${SENDER}`, {
    headers: { "x-api-key": otherKey.plaintext },
  });
  assert.equal(otherTenant.status, 403);
});
