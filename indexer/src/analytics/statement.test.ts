/**
 * Auditable historical accrual statement tests (issue #829): reconciliation
 * over fixture journals (pause/rate-change/cancel cases and exact boundary
 * seconds), provenance references, retracted/reorg exclusion notes,
 * deterministic byte-identical bundles, tamper detection, offline verifier
 * CLI, streaming batch parity, and address/tenant authorisation.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { createApp } from "../index.js";
import type { DecodedEvent, EventValue } from "../types.js";
import { StreamStore } from "../store.js";
import { AnalyticsMetrics } from "./metrics.js";
import { AnalyticsRefresher } from "./refresh.js";
import {
  STATEMENT_DETAIL_FILE,
  STATEMENT_SCHEMA,
  STATEMENT_STREAM_FILE,
  assertBalancesReconcile,
  buildStatementBundle,
  canonicalJson,
  computeAccrualStatement,
  generateStatementBundle,
  parseStatementCsv,
  serializeStatementBundle,
  statementToCsv,
  verifyStatementBundle,
  type AccrualStatement,
  type StatementBundle,
  type StatementManifest,
} from "./statement.js";

const BASE_SEC = 1_767_225_600;
const BASE_MS = BASE_SEC * 1000;
const SENDER = `G${"A".repeat(55)}`;
const RECIPIENT = `G${"B".repeat(55)}`;
const OTHER_SENDER = `G${"C".repeat(55)}`;
const OTHER_RECIPIENT = `G${"D".repeat(55)}`;
const TOKEN_A = `C${"A".repeat(55)}`;
const TOKEN_B = `C${"B".repeat(55)}`;
const SIGNER = Keypair.random();

function event(
  id: string,
  name: string,
  ledger: number,
  data: Record<string, EventValue>,
  streamId: string | null = "1",
): DecodedEvent {
  return {
    id,
    pagingToken: String(ledger),
    ledger,
    ledgerClosedAt: new Date((BASE_SEC + ledger) * 1000).toISOString(),
    contractId: "Ccontract",
    name,
    streamId,
    data,
  };
}

function created(
  id: string,
  streamId: string,
  ledger: number,
  overrides: { sender?: string; recipient?: string; token?: string; deposit?: bigint; start?: number; end?: number } = {},
): DecodedEvent {
  return event(
    id,
    "stream_created",
    ledger,
    {
      sender: overrides.sender ?? SENDER,
      recipient: overrides.recipient ?? RECIPIENT,
      token: overrides.token ?? TOKEN_A,
      deposit: overrides.deposit ?? 100n,
      start_time: BigInt(overrides.start ?? BASE_SEC),
      end_time: BigInt(overrides.end ?? BASE_SEC + 100),
      cancelable: true,
    },
    streamId,
  );
}

function fixtureStore(events: DecodedEvent[]): StreamStore {
  const store = new StreamStore(":memory:");
  const lastLedger = events.reduce((max, item) => Math.max(max, item.ledger), 0);
  store.ingestPage(events, String(lastLedger), lastLedger);
  return store;
}

function basicEvents(): DecodedEvent[] {
  return [
    created("create-1", "1", 0),
    created("create-2", "2", 5, { sender: OTHER_SENDER, recipient: OTHER_RECIPIENT, token: TOKEN_A, deposit: 500n }),
    created("create-3", "3", 6, { token: TOKEN_B, deposit: 200n }),
    event("withdraw-1", "withdrawn", 20, { recipient: RECIPIENT, amount: 15n, withdrawn_total: 15n }, "1"),
  ];
}

test("statement figures reconcile per stream/token for a period and exclude unrelated tenants", (t) => {
  const store = fixtureStore(basicEvents());
  t.after(() => store.close());
  const statement = computeAccrualStatement({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS + 10_000,
    toMs: BASE_MS + 60_000,
  });

  assert.equal(statement.schema, STATEMENT_SCHEMA);
  assert.equal(statement.subject.address, SENDER);
  assert.deepEqual(statement.period, { from_ms: BASE_MS + 10_000, to_ms: BASE_MS + 60_000 });
  assert.deepEqual(statement.as_of, {
    seq: 4,
    ledger: 20,
    ledger_closed_at: new Date((BASE_SEC + 20) * 1000).toISOString(),
  });
  assert.deepEqual(statement.streams.map((row) => row.stream_id), ["1", "3"]);
  const one = statement.streams[0]!;
  assert.equal(one.token, TOKEN_A);
  assert.deepEqual(one.roles, ["sender"]);
  assert.deepEqual(one.opening, { accrued: "10", claimed: "0", settled: "0", refunded: "0", remaining: "10" });
  assert.deepEqual(one.movement, { accrued: "50", claimed: "15", settled: "0", refunded: "0", remaining: "35" });
  assert.deepEqual(one.closing, { accrued: "60", claimed: "15", settled: "0", refunded: "0", remaining: "45" });
  assert.equal(one.event_refs.length, 2);
  const withdrawRef = one.event_refs.find((ref) => ref.name === "withdrawn")!;
  assert.equal(withdrawRef.seq, 4);
  assert.equal(withdrawRef.ledger, 20);
  assert.equal(withdrawRef.event_id, "withdraw-1");
  assert.equal(withdrawRef.in_period, true);
  assert.deepEqual(withdrawRef.effects, { claimed: "15" });
  assert.equal(one.event_refs.find((ref) => ref.name === "stream_created")!.in_period, false);

  const three = statement.streams[1]!;
  assert.equal(three.token, TOKEN_B);
  assert.deepEqual(three.opening, { accrued: "20", claimed: "0", settled: "0", refunded: "0", remaining: "20" });
  assert.deepEqual(three.movement, { accrued: "100", claimed: "0", settled: "0", refunded: "0", remaining: "100" });
  assert.deepEqual(three.closing, { accrued: "120", claimed: "0", settled: "0", refunded: "0", remaining: "120" });

  assert.equal(statement.token_totals.length, 2);
  const tokenA = statement.token_totals.find((row) => row.token === TOKEN_A)!;
  assert.equal(tokenA.stream_count, 1);
  assert.deepEqual(tokenA.closing, { accrued: "60", claimed: "15", settled: "0", refunded: "0", remaining: "45" });
  const tokenB = statement.token_totals.find((row) => row.token === TOKEN_B)!;
  assert.equal(tokenB.closing.accrued, "120");
  assert.equal(statement.totals.stream_count, 2);
  assert.equal(statement.totals.token_count, 2);
  assert.deepEqual(statement.totals.closing, {
    accrued: "180",
    claimed: "15",
    settled: "0",
    refunded: "0",
    remaining: "165",
  });
  for (const row of statement.streams) assertBalancesReconcile(row.stream_id, row.opening, row.movement, row.closing);
  assert.equal(statement.retractions.excluded_count, 0);
  assert.match(statement.retractions.note, /No retracted or reorged journal rows/);

  // Filtering: token and stream filters narrow without changing figures.
  const onlyTokenB = computeAccrualStatement({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS + 10_000,
    toMs: BASE_MS + 60_000,
    token: TOKEN_B,
  });
  assert.deepEqual(onlyTokenB.streams.map((row) => row.stream_id), ["3"]);
  assert.equal(onlyTokenB.token_totals.length, 1);
  const onlyStream1 = computeAccrualStatement({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS + 10_000,
    toMs: BASE_MS + 60_000,
    streamId: "1",
  });
  assert.deepEqual(onlyStream1.streams.map((row) => row.stream_id), ["1"]);

  // Bundle contains no other tenant's data: unrelated stream parties never
  // appear, and a foreign stream filter is refused.
  const bundle = generateStatementBundle({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS + 10_000,
    toMs: BASE_MS + 60_000,
    signer: SIGNER,
  });
  const statementText = bundle.files[STATEMENT_STREAM_FILE]!;
  assert.equal(statementText.includes(OTHER_SENDER), false);
  assert.equal(statementText.includes(OTHER_RECIPIENT), false);
  assert.equal(bundle.files[STATEMENT_DETAIL_FILE]!.includes(OTHER_SENDER), false);
  assert.throws(
    () =>
      computeAccrualStatement({
        journal: store.outbox,
        address: SENDER,
        fromMs: BASE_MS,
        toMs: BASE_MS + 60_000,
        streamId: "2",
      }),
    /stream 2 is not associated with address/,
  );
});

test("period boundaries mid-accrual honour pause/resume at the exact boundary second", (t) => {
  const store = fixtureStore([
    created("pause-create", "1", 0),
    event("pause-1", "stream_paused", 20, { paused_at: BigInt(BASE_SEC + 20) }, "1"),
    event("resume-1", "stream_resumed", 30, { new_end_time: BigInt(BASE_SEC + 110) }, "1"),
  ]);
  t.after(() => store.close());

  // During the pause (wall second 25) accrual is frozen at 20; at the exact
  // resume second (30) it is still 20, then it accrues again.
  const duringPause = computeAccrualStatement({
    journal: store.outbox,
    address: RECIPIENT,
    fromMs: BASE_MS + 15_000,
    toMs: BASE_MS + 25_000,
  });
  assert.equal(duringPause.streams[0]!.opening.accrued, "15");
  assert.equal(duringPause.streams[0]!.closing.accrued, "20");
  assert.equal(duringPause.streams[0]!.movement.accrued, "5");

  const boundary = computeAccrualStatement({
    journal: store.outbox,
    address: RECIPIENT,
    fromMs: BASE_MS + 30_000,
    toMs: BASE_MS + 40_000,
  });
  assert.equal(boundary.streams[0]!.opening.accrued, "20");
  assert.equal(boundary.streams[0]!.closing.accrued, "30");
  assert.equal(boundary.streams[0]!.movement.accrued, "10");
  assert.deepEqual(boundary.streams[0]!.roles, ["recipient"]);
});

test("rate-change schedules apply at the exact effective boundary second", (t) => {
  const store = fixtureStore([
    created("rate-create", "1", 0),
    event(
      "rate-1",
      "rate_change_accepted",
      10,
      {
        new_amount_per_second: 2n,
        deposit: 170n,
        adjustment: 70n,
        effective_from: BigInt(BASE_SEC + 30),
        reserved_at_new_rate: 140n,
      },
      "1",
    ),
  ]);
  t.after(() => store.close());

  const statement = computeAccrualStatement({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS + 30_000,
    toMs: BASE_MS + 50_000,
  });
  const row = statement.streams[0]!;
  assert.equal(row.opening.accrued, "30");
  assert.equal(row.closing.accrued, "70");
  assert.equal(row.movement.accrued, "40");
  assertBalancesReconcile("rate", row.opening, row.movement, row.closing);
  assert.ok(row.event_refs.some((ref) => ref.name === "rate_change_accepted" && ref.in_period === false));
});

test("cancellation settles/refunds inside the period and reconciles accrued movement", (t) => {
  const store = fixtureStore([
    created("cancel-create", "1", 0),
    created("inside-create", "2", 45, {
      token: TOKEN_B,
      deposit: 55n,
      start: BASE_SEC + 45,
      end: BASE_SEC + 100,
    }),
    event("inside-summary", "streams_created", 46, { sender: SENDER, stream_ids: ["2"] }, null),
    event("cancel-1", "stream_cancelled", 80, { sender_amount: 50n, recipient_amount: 50n }, "1"),
    event("cancel-summary", "batch_withdraw_summary", 81, { total_amount: 50n }, null),
  ]);
  t.after(() => store.close());
  const statement = computeAccrualStatement({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS + 40_000,
    toMs: BASE_MS + 90_000,
  });
  assert.equal(statement.totals.stream_count, 2);
  assert.deepEqual(statement.streams.map((item) => item.stream_id), ["1", "2"]);
  const row = statement.streams[0]!;
  assert.deepEqual(row.opening, { accrued: "40", claimed: "0", settled: "0", refunded: "0", remaining: "40" });
  assert.deepEqual(row.movement, { accrued: "10", claimed: "0", settled: "50", refunded: "50", remaining: "-40" });
  assert.deepEqual(row.closing, { accrued: "50", claimed: "0", settled: "50", refunded: "50", remaining: "0" });
  assertBalancesReconcile("cancel", row.opening, row.movement, row.closing);
  const cancelRef = row.event_refs.find((ref) => ref.name === "stream_cancelled")!;
  assert.equal(cancelRef.in_period, true);
  assert.deepEqual(cancelRef.effects, { settled: "50", refunded: "50" });
  assert.deepEqual(row.roles.includes("sender"), true);

  // A stream created inside the period starts from zero opening and reconciles
  // without pricing the batch summary events.
  const inside = statement.streams[1]!;
  assert.deepEqual(inside.opening, { accrued: "0", claimed: "0", settled: "0", refunded: "0", remaining: "0" });
  assert.deepEqual(inside.movement, { accrued: "45", claimed: "0", settled: "0", refunded: "0", remaining: "45" });
  assert.deepEqual(inside.closing, { accrued: "45", claimed: "0", settled: "0", refunded: "0", remaining: "45" });
  assert.equal(inside.event_refs.some((ref) => ref.name === "streams_created" || ref.name === "batch_withdraw_summary"), false);
  assert.equal(statement.token_totals.every((total) => total.movement.accrued === total.closing.accrued || total.stream_count > 0), true);
});

test("retracted reorg rows are excluded from figures with an explicit note", (t) => {
  const store = fixtureStore([
    created("retract-create", "1", 10),
    event("retract-withdraw", "withdrawn", 20, { recipient: RECIPIENT, amount: 30n, withdrawn_total: 30n }, "1"),
  ]);
  t.after(() => store.close());
  store.outbox.retractAfterLedger(15, "chain_reorg");

  const statement = computeAccrualStatement({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS,
    toMs: BASE_MS + 60_000,
  });
  const row = statement.streams[0]!;
  assert.equal(row.closing.claimed, "0");
  assert.equal(row.event_refs.some((ref) => ref.event_id === "retract-withdraw"), false);
  assert.equal(statement.retractions.excluded_count, 1);
  assert.equal(statement.retractions.events[0]!.event_id, "retract-withdraw");
  assert.equal(statement.retractions.events[0]!.retract_reason, "chain_reorg");
  assert.match(statement.retractions.note, /excluded before computation/);

  const bundle = generateStatementBundle({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS,
    toMs: BASE_MS + 60_000,
    signer: SIGNER,
  });
  assert.equal(bundle.manifest.counts.retracted_events_excluded, 1);
  assert.match(bundle.manifest.retraction_note, /excluded before computation/);
  const bundledStatement = JSON.parse(bundle.files[STATEMENT_STREAM_FILE]!) as AccrualStatement;
  assert.equal(
    bundledStatement.streams.some((row) => row.event_refs.some((ref) => ref.event_id === "retract-withdraw")),
    false,
  );
  assert.equal(bundledStatement.retractions.events[0]!.event_id, "retract-withdraw");
  assert.equal(verifyStatementBundle(bundle, { pinnedPublicKey: SIGNER.publicKey() }).ok, true);
});

test("same journal and period produce a byte-identical signed bundle", (t) => {
  const store = fixtureStore(basicEvents());
  t.after(() => store.close());
  const options = {
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS + 10_000,
    toMs: BASE_MS + 60_000,
    signer: SIGNER,
  };
  const first = generateStatementBundle(options);
  const second = generateStatementBundle(options);
  assert.equal(serializeStatementBundle(first), serializeStatementBundle(second));
  assert.deepEqual(first, second);
  assert.equal(first.manifest.signature, second.manifest.signature);
  assert.deepEqual(
    first.manifest.files.map((file) => file.path),
    [STATEMENT_STREAM_FILE, STATEMENT_DETAIL_FILE],
  );
  const statement = JSON.parse(first.files[STATEMENT_STREAM_FILE]!) as AccrualStatement;
  assert.equal(first.files[STATEMENT_STREAM_FILE], canonicalJson(statement));
  assert.equal(first.files[STATEMENT_DETAIL_FILE], statementToCsv(statement));
  assert.equal(verifyStatementBundle(first, { pinnedPublicKey: SIGNER.publicKey() }).ok, true);
});

test("streaming batches produce identical output and drop unrelated events from memory", (t) => {
  const events: DecodedEvent[] = [];
  for (let i = 0; i < 60; i += 1) {
    events.push(
      created(`bulk-${i}`, String(100 + i), i, {
        sender: OTHER_SENDER,
        recipient: OTHER_RECIPIENT,
        token: TOKEN_A,
        deposit: 1000n,
      }),
    );
  }
  events.push(created("subject-create", "50", 70));
  events.push(event("subject-withdraw", "withdrawn", 80, { recipient: RECIPIENT, amount: 25n, withdrawn_total: 25n }, "50"));
  const store = fixtureStore(events);
  t.after(() => store.close());

  const large = generateStatementBundle({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS + 50_000,
    toMs: BASE_MS + 90_000,
    signer: SIGNER,
    batchSize: 1000,
  });
  const small = generateStatementBundle({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS + 50_000,
    toMs: BASE_MS + 90_000,
    signer: SIGNER,
    batchSize: 2,
  });
  assert.equal(serializeStatementBundle(large), serializeStatementBundle(small));
  const statement = JSON.parse(large.files[STATEMENT_STREAM_FILE]!) as AccrualStatement;
  assert.deepEqual(statement.streams.map((row) => row.stream_id), ["50"]);
  assert.equal(statement.streams[0]!.closing.claimed, "25");
  assert.equal(statement.streams[0]!.closing.accrued, "90");
});

test("tampering a file, figure or manifest fails verification with clear errors", (t) => {
  const store = fixtureStore(basicEvents());
  t.after(() => store.close());
  const bundle = generateStatementBundle({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS + 10_000,
    toMs: BASE_MS + 60_000,
    signer: SIGNER,
  });
  const clone = (): StatementBundle => JSON.parse(serializeStatementBundle(bundle)) as StatementBundle;
  assert.equal(verifyStatementBundle(clone(), { pinnedPublicKey: SIGNER.publicKey() }).ok, true);

  const tamperedStatement = clone();
  const statement = JSON.parse(tamperedStatement.files[STATEMENT_STREAM_FILE]!) as AccrualStatement;
  statement.streams[0]!.closing.accrued = "999";
  tamperedStatement.files[STATEMENT_STREAM_FILE] = JSON.stringify(statement);
  const statementResult = verifyStatementBundle(tamperedStatement, { pinnedPublicKey: SIGNER.publicKey() });
  assert.equal(statementResult.ok, false);
  assert.match(statementResult.errors.join("\n"), /statement\.json: sha256 does not match the manifest \(tampered file\)/);
  assert.match(statementResult.errors.join("\n"), /statement reconciliation failed|does not reconcile/);

  const tamperedCsv = clone();
  tamperedCsv.files[STATEMENT_DETAIL_FILE] = tamperedCsv.files[STATEMENT_DETAIL_FILE]!.replace(",50,60,", ",50,61,");
  const csvResult = verifyStatementBundle(tamperedCsv, { pinnedPublicKey: SIGNER.publicKey() });
  assert.equal(csvResult.ok, false);
  assert.match(csvResult.errors.join("\n"), /detail\.csv: sha256 does not match the manifest \(tampered file\)/);

  const tamperedManifest = clone();
  tamperedManifest.manifest.counts.streams = 99;
  assert.match(
    verifyStatementBundle(tamperedManifest, { pinnedPublicKey: SIGNER.publicKey() }).errors.join("\n"),
    /signature does not verify/,
  );

  const missingFile = clone();
  delete missingFile.files[STATEMENT_DETAIL_FILE];
  assert.match(
    verifyStatementBundle(missingFile, { pinnedPublicKey: SIGNER.publicKey() }).errors.join("\n"),
    /detail\.csv: file is missing/,
  );

  const extraFile = clone();
  extraFile.files["extra.txt"] = "hello";
  assert.match(
    verifyStatementBundle(extraFile, { pinnedPublicKey: SIGNER.publicKey() }).errors.join("\n"),
    /extra\.txt: file is present in the bundle but not listed/,
  );

  const attacker = Keypair.random();
  const forged = buildStatementBundle(JSON.parse(bundle.files[STATEMENT_STREAM_FILE]!) as AccrualStatement, attacker);
  const forgedResult = verifyStatementBundle(forged, { pinnedPublicKey: SIGNER.publicKey() });
  assert.equal(forgedResult.ok, false);
  assert.match(forgedResult.errors.join("\n"), /does not match the pinned operator key/);

  // A malformed statement structure must not throw.
  const malformed = clone();
  malformed.files[STATEMENT_STREAM_FILE] = "{not json";
  const malformedResult = verifyStatementBundle(malformed, { pinnedPublicKey: SIGNER.publicKey() });
  assert.equal(malformedResult.ok, false);
  assert.match(malformedResult.errors.join("\n"), /not valid JSON/);
});

test("statement API exports bundle JSON/CSV/manifest and enforces auth and parameters", async (t) => {
  const store = fixtureStore(basicEvents());
  const metrics = new AnalyticsMetrics();
  const refresher = new AnalyticsRefresher(store.analytics, metrics);
  const app = createApp(
    store,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    {
      refresher,
      metrics,
      apiToken: "statement-test-token",
      statements: { signer: SIGNER },
    },
  );
  const unconfiguredApp = createApp(
    store,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { refresher, metrics, apiToken: "statement-test-token" },
  );
  const servers: Server[] = [createServer(app), createServer(unconfiguredApp)];
  try {
    const bases: string[] = [];
    for (const server of servers) {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      bases.push(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    }
    const url = (base: string, suffix = "") =>
      `${base}/api/analytics/statements/${SENDER}?from_ms=${BASE_MS + 10_000}&to_ms=${BASE_MS + 60_000}${suffix}`;
    const get = async (target: string, token = "statement-test-token") => {
      const headers: Record<string, string> = {};
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetch(target, { headers });
      const text = await res.text();
      return { status: res.status, headers: res.headers, text };
    };

    assert.equal((await get(url(bases[0]!), "")).status, 401);
    assert.equal((await get(url(bases[0]!), "wrong")).status, 401);

    const response = await get(url(bases[0]!));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-statement-signer"), SIGNER.publicKey());
    assert.equal(response.headers.get("x-statement-as-of-ledger"), "20");
    const bundle = JSON.parse(response.text) as StatementBundle;
    const verified = verifyStatementBundle(bundle, { pinnedPublicKey: SIGNER.publicKey() });
    assert.deepEqual(verified.errors, []);
    assert.equal(verified.ok, true);

    const statementResponse = await get(url(bases[0]!, "&format=statement"));
    assert.equal(statementResponse.status, 200);
    assert.equal((JSON.parse(statementResponse.text) as AccrualStatement).schema, STATEMENT_SCHEMA);

    const csvResponse = await get(url(bases[0]!, "&format=csv"));
    assert.equal(csvResponse.status, 200);
    assert.match(csvResponse.headers.get("content-type") ?? "", /text\/csv/);
    assert.equal(csvResponse.text, bundle.files[STATEMENT_DETAIL_FILE]);
    assert.equal(parseStatementCsv(csvResponse.text)[0]![0], "1");

    const manifestResponse = await get(url(bases[0]!, "&format=manifest"));
    assert.equal(manifestResponse.status, 200);
    assert.equal((JSON.parse(manifestResponse.text) as StatementManifest).signature, bundle.manifest.signature);

    assert.equal((await get(`${bases[0]}/api/analytics/statements/${SENDER}?from_ms=10`)).status, 400);
    assert.equal((await get(`${bases[0]}/api/analytics/statements/${SENDER}?from_ms=60&to_ms=10`)).status, 400);
    assert.equal((await get(`${bases[0]}/api/analytics/statements/not-an-address?from_ms=0&to_ms=1`)).status, 400);
    assert.equal((await get(url(bases[0]!, "&stream_id=nope"))).status, 400);
    assert.equal((await get(url(bases[0]!, "&format=xml"))).status, 400);
    const foreignStream = await get(url(bases[0]!, "&stream_id=2"));
    assert.equal(foreignStream.status, 403);
    assert.match(foreignStream.text, /stream_not_authorised/);

    const unconfigured = await get(url(bases[1]!));
    assert.equal(unconfigured.status, 503);
    assert.match(unconfigured.text, /statement_export_not_configured/);
  } finally {
    for (const server of servers) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    store.close();
  }
});

test("tenant API keys may read only their owning address; operator keys may read any", async (t) => {
  const store = fixtureStore(basicEvents());
  const metrics = new AnalyticsMetrics();
  const refresher = new AnalyticsRefresher(store.analytics, metrics);
  const app = createApp(
    store,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    {
      refresher,
      metrics,
      statements: {
        signer: SIGNER,
        addressOwners: { [SENDER]: "acme", [OTHER_SENDER]: "globex" },
      },
    },
    undefined,
    undefined,
    undefined,
    { enabled: true, adminToken: "statement-admin-token" },
  );
  const server = createServer(app);
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const statementUrl = (address: string) =>
      `${base}/api/analytics/statements/${address}?from_ms=${BASE_MS + 10_000}&to_ms=${BASE_MS + 60_000}`;
    const mint = async (tenantId: string, scopes: string[]): Promise<string> => {
      const res = await fetch(`${base}/api/keys`, {
        method: "POST",
        headers: { authorization: "Bearer statement-admin-token", "content-type": "application/json" },
        body: JSON.stringify({ tenant_id: tenantId, name: scopes.join("-"), scopes }),
      });
      assert.equal(res.status, 201);
      return ((await res.json()) as { key: string }).key;
    };
    const acmeKey = await mint("acme", ["analytics:read"]);
    const operatorKey = await mint("acme", ["analytics:read", "operator:admin"]);

    assert.equal((await fetch(statementUrl(SENDER))).status, 401);

    const own = await fetch(statementUrl(SENDER), { headers: { "x-api-key": acmeKey } });
    assert.equal(own.status, 200);
    const ownBundle = (await own.json()) as StatementBundle;
    assert.equal(verifyStatementBundle(ownBundle, { pinnedPublicKey: SIGNER.publicKey() }).ok, true);
    assert.equal(JSON.stringify(ownBundle).includes(OTHER_SENDER), false);

    const foreign = await fetch(statementUrl(OTHER_SENDER), { headers: { "x-api-key": acmeKey } });
    assert.equal(foreign.status, 403);
    assert.match(await foreign.text(), /address_not_authorised/);

    const unmapped = await fetch(statementUrl(`G${"E".repeat(55)}`), { headers: { "x-api-key": acmeKey } });
    assert.equal(unmapped.status, 403);
    assert.match(await unmapped.text(), /address_not_authorised/);

    const operator = await fetch(statementUrl(OTHER_SENDER), { headers: { "x-api-key": operatorKey } });
    assert.equal(operator.status, 200);
    const operatorBundle = (await operator.json()) as StatementBundle;
    const operatorStatement = JSON.parse(operatorBundle.files[STATEMENT_STREAM_FILE]!) as AccrualStatement;
    assert.deepEqual(operatorStatement.streams.map((row) => row.stream_id), ["2"]);
    assert.equal(JSON.stringify(operatorBundle).includes(SENDER), false);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("offline verifier CLI works on bundle JSON and export directory, and rejects tampering", (t) => {
  const store = fixtureStore(basicEvents());
  t.after(() => store.close());
  const bundle = generateStatementBundle({
    journal: store.outbox,
    address: SENDER,
    fromMs: BASE_MS + 10_000,
    toMs: BASE_MS + 60_000,
    signer: SIGNER,
  });
  const dir = mkdtempSync(join(tmpdir(), "statement-verify-"));
  const bundlePath = join(dir, "bundle.json");
  writeFileSync(bundlePath, serializeStatementBundle(bundle));
  const exportDir = mkdtempSync(join(tmpdir(), "statement-export-"));
  writeFileSync(join(exportDir, "manifest.json"), JSON.stringify(bundle.manifest));
  writeFileSync(join(exportDir, STATEMENT_STREAM_FILE), bundle.files[STATEMENT_STREAM_FILE]!);
  writeFileSync(join(exportDir, STATEMENT_DETAIL_FILE), bundle.files[STATEMENT_DETAIL_FILE]!);

  const cli = fileURLToPath(new URL("./statement-cli.js", import.meta.url));
  const run = (...argv: string[]) => spawnSync(process.execPath, [cli, ...argv], { encoding: "utf8" });

  const unpinnedRefused = run(bundlePath);
  assert.equal(unpinnedRefused.status, 2);
  assert.match(unpinnedRefused.stderr, /--pubkey is required/);

  const unpinned = run(bundlePath, "--allow-unpinned");
  assert.equal(unpinned.status, 3);
  assert.match(unpinned.stderr, /WARNING: --allow-unpinned/);
  assert.match(unpinned.stdout, /^UNPINNED:/m);
  assert.doesNotMatch(unpinned.stdout, /^OK:/m);

  const pinned = run(bundlePath, "--pubkey", SIGNER.publicKey());
  assert.equal(pinned.status, 0);
  assert.match(pinned.stdout, /^OK:/m);

  const pinnedDir = run("--dir", exportDir, "--pubkey", SIGNER.publicKey());
  assert.equal(pinnedDir.status, 0);
  assert.match(pinnedDir.stdout, /^OK:/m);

  // Tamper the CSV in the directory: hash mismatch names the file.
  const tamperedDir = mkdtempSync(join(tmpdir(), "statement-export-tampered-"));
  writeFileSync(join(tamperedDir, "manifest.json"), JSON.stringify(bundle.manifest));
  writeFileSync(join(tamperedDir, STATEMENT_STREAM_FILE), bundle.files[STATEMENT_STREAM_FILE]!);
  writeFileSync(
    join(tamperedDir, STATEMENT_DETAIL_FILE),
    bundle.files[STATEMENT_DETAIL_FILE]!.replace(",50,60,", ",50,61,"),
  );
  const tamperedDirResult = run("--dir", tamperedDir, "--pubkey", SIGNER.publicKey());
  assert.equal(tamperedDirResult.status, 1);
  assert.match(tamperedDirResult.stderr, /FAIL: detail\.csv: sha256 does not match the manifest/);

  const tamperedBundle = JSON.parse(serializeStatementBundle(bundle)) as StatementBundle;
  tamperedBundle.files[STATEMENT_STREAM_FILE] = tamperedBundle.files[STATEMENT_STREAM_FILE]!.replace('"60"', '"61"');
  const tamperedPath = join(dir, "tampered.json");
  writeFileSync(tamperedPath, JSON.stringify(tamperedBundle));
  const tamperedResult = run(tamperedPath, "--pubkey", SIGNER.publicKey());
  assert.equal(tamperedResult.status, 1);
  assert.match(tamperedResult.stderr, /FAIL: statement\.json: sha256 does not match the manifest/);

  const forged = buildStatementBundle(
    JSON.parse(bundle.files[STATEMENT_STREAM_FILE]!) as AccrualStatement,
    Keypair.random(),
  );
  const forgedPath = join(dir, "forged.json");
  writeFileSync(forgedPath, serializeStatementBundle(forged));
  const forgedResult = run(forgedPath, "--pubkey", SIGNER.publicKey());
  assert.equal(forgedResult.status, 1);
  assert.match(forgedResult.stderr, /pinned/);

  const brokenPath = join(dir, "broken.json");
  writeFileSync(brokenPath, "{not json");
  const broken = run(brokenPath, "--pubkey", SIGNER.publicKey());
  assert.equal(broken.status, 2);
  assert.match(broken.stderr, /not valid JSON/);
  assert.doesNotMatch(broken.stderr, /\n\s+at\s/);

  const shapelessPath = join(dir, "shapeless.json");
  writeFileSync(shapelessPath, JSON.stringify({ hello: "world" }));
  const shapeless = run(shapelessPath, "--pubkey", SIGNER.publicKey());
  assert.equal(shapeless.status, 2);
  assert.match(shapeless.stderr, /not a signed statement bundle/);
  assert.doesNotMatch(shapeless.stderr, /\n\s+at\s/);

  // The directory export keeps the original bytes readable.
  assert.match(readFileSync(join(exportDir, STATEMENT_DETAIL_FILE), "utf8"), /stream_id,token,roles/);
});
