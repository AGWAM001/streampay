import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createApp } from "../index.js";
import { OutboxStore } from "../outbox/store.js";
import { StreamStore } from "../store.js";
import type { DecodedEvent, EventValue } from "../types.js";
import { cohortStart, exactMedianBigInt } from "./fold.js";
import { AnalyticsMetrics } from "./metrics.js";
import { AnalyticsRefresher } from "./refresh.js";
import { AnalyticsStore } from "./store.js";
import { ANALYTICS_HISTORY_KEY, ANALYTICS_HISTORY_START_LEDGER_KEY, type JournalSource, VIEW_NAMES } from "./types.js";

const BASE_SEC = 1_767_225_600;
const BASE_MS = BASE_SEC * 1000;
const SENDER = "Gsender";
const RECIPIENT = "Grecipient";
const TOKEN = "Ctoken";

function event(
  id: string,
  name: string,
  ledger: number,
  data: Record<string, EventValue>,
  streamId: string | null = "1"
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

function created(id = "create-1", streamId = "1", deposit = 1000n): DecodedEvent {
  return event(id, "stream_created", 10, {
    sender: SENDER,
    recipient: RECIPIENT,
    token: TOKEN,
    deposit,
    start_time: BigInt(BASE_SEC),
    end_time: BigInt(BASE_SEC + 100),
    cancelable: true,
  }, streamId);
}

function drain(analytics: AnalyticsStore): void {
  for (;;) {
    if (analytics.refreshOnce() === null) return;
  }
}

function rows(store: StreamStore, table: string, columns: string, order: string): Record<string, unknown>[] {
  return store.db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${order}`).all() as Record<string, unknown>[];
}

function viewSnapshot(store: StreamStore): Record<string, Record<string, unknown>[]> {
  return {
    address_totals: rows(
      store,
      "analytics_address_totals",
      "address, role, token, streams_created, streams_active, funded, claimed, settled, refunded, rate_per_second",
      "address, role, token"
    ),
    asset_totals: rows(
      store,
      "analytics_asset_totals",
      "token, streams_created, streams_active, funded, claimed, settled, refunded, rate_per_second",
      "token"
    ),
    accrual_buckets: rows(
      store,
      "analytics_accrual_buckets",
      "token, bucket_start_ms, funded, claimed, settled, refunded, streams_created, cancellations, withdrawals",
      "token, bucket_start_ms"
    ),
    rate_ladder: rows(store, "analytics_rate_ladder", "token, bucket_start_ms, rate_delta", "token, bucket_start_ms"),
  };
}

function ladder(store: StreamStore): Array<[number, bigint]> {
  return rows(store, "analytics_rate_ladder", "bucket_start_ms, rate_delta", "bucket_start_ms")
    .map((row) => [Number(row.bucket_start_ms), BigInt(String(row.rate_delta))]);
}

test("cash-flow fixtures keep portfolio escrow balanced", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  store.ingest(created());
  store.ingest(event("topup-1", "stream_topped_up", 20, { sender: SENDER, amount: 500n, new_deposit: 1500n }));
  store.ingest(event("withdraw-1", "withdrawn", 30, { recipient: RECIPIENT, amount: 200n, withdrawn_total: 200n }));
  store.ingest(event("cancel-1", "stream_cancelled", 40, { sender_amount: 500n, recipient_amount: 800n }));
  drain(store.analytics);

  const [asset] = store.analytics.readAsset(TOKEN);
  assert.ok(asset);
  assert.equal(asset.streams_created, 1n);
  assert.equal(asset.streams_active, 0n);
  assert.equal(asset.funded, 1500n);
  assert.equal(asset.claimed, 200n);
  assert.equal(asset.settled, 800n);
  assert.equal(asset.refunded, 500n);
  assert.equal(asset.rate_per_second, 0n);
  assert.equal(asset.escrow_remaining, 0n);

  const sender = store.analytics.readAddress(SENDER, { role: "sender" })[0];
  const recipient = store.analytics.readAddress(RECIPIENT, { role: "recipient" })[0];
  assert.ok(sender);
  assert.ok(recipient);
  assert.equal(sender.funded, 1500n);
  assert.equal(sender.refunded, 500n);
  assert.equal(recipient.claimed, 200n);
  assert.equal(recipient.settled, 800n);
  assert.equal(Object.hasOwn(sender, "escrow_remaining"), false);
  assert.equal(Object.hasOwn(recipient, "escrow_remaining"), false);

  const [bucket] = store.analytics.readBuckets({ token: TOKEN });
  assert.ok(bucket);
  assert.equal(bucket.funded, 1500n);
  assert.equal(bucket.claimed, 200n);
  assert.equal(bucket.settled, 800n);
  assert.equal(bucket.refunded, 500n);
  assert.equal(bucket.streams_created, 1n);
  assert.equal(bucket.cancellations, 1n);
  assert.equal(bucket.withdrawals, 1n);
});

test("atomic batch creation facts price each stream once and unlock lifecycle events", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  const secondRecipient = "Gsecondrecipient";
  store.ingest(created("atomic-create-1", "1", 100n));
  store.ingest(event("atomic-create-2", "stream_created", 11, {
    sender: SENDER,
    recipient: secondRecipient,
    token: TOKEN,
    deposit: 200n,
    start_time: BigInt(BASE_SEC),
    end_time: BigInt(BASE_SEC + 100),
    cancelable: true,
  }, "2"));
  store.ingest(event("atomic-summary", "streams_created", 11, {
    sender: SENDER,
    stream_ids: ["1", "2"],
  }, null));
  store.ingest(event("atomic-topup", "stream_topped_up", 12, {
    sender: SENDER,
    amount: 50n,
    new_deposit: 150n,
  }, "1"));
  drain(store.analytics);

  const [asset] = store.analytics.readAsset(TOKEN);
  assert.ok(asset);
  assert.equal(asset.streams_created, 2n);
  assert.equal(asset.streams_active, 2n);
  assert.equal(asset.funded, 350n);
  assert.equal(asset.rate_per_second, 3n);
  assert.equal(store.analytics.readAddress(secondRecipient, { role: "recipient" })[0]?.streams_created, 1n);
  assert.equal(store.analytics.stats().events_applied, 3);
  assert.equal(store.analytics.stats().events_counted_only, 1);
  assert.equal(store.analytics.stats().events_skipped_unknown, 0);
});

test("an independent naive event scan matches every incremental cash-flow view", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { batchSize: 1, bucketMs: 10_000 } } });
  t.after(() => store.close());
  const otherRecipient = "Gotherrecipient";
  const payer = "Gpayer";
  const refundTarget = "Grefundtarget";
  const events = [
    created("naive-create-1", "1", 100n),
    event("naive-create-2", "stream_created", 11, {
      sender: SENDER, recipient: otherRecipient, token: TOKEN, deposit: 250n,
      start_time: BigInt(BASE_SEC), end_time: BigInt(BASE_SEC + 100), cancelable: true,
    }, "2"),
    event("naive-topup", "stream_topped_up", 12, { sender: payer, amount: 50n, new_deposit: 150n }, "1"),
    event("naive-rate-1", "rate_change_accepted", 13, {
      new_amount_per_second: 1n, deposit: 170n, adjustment: 20n,
      effective_from: BigInt(BASE_SEC + 30), reserved_at_new_rate: 140n,
    }, "1"),
    event("naive-rate-2", "rate_change_accepted", 14, {
      new_amount_per_second: 1n, deposit: 200n, adjustment: -50n,
      effective_from: BigInt(BASE_SEC + 30), reserved_at_new_rate: 170n,
    }, "2"),
    event("naive-withdraw", "withdrawn", 15, { recipient: RECIPIENT, amount: 30n, withdrawn_total: 30n }, "1"),
    event("naive-refund-target", "stream_refund_target_changed", 16, { new_target: refundTarget }, "1"),
    event("naive-cancel-1", "stream_cancelled", 17, { sender_amount: 70n, recipient_amount: 70n }, "1"),
    event("naive-cancel-2", "stream_cancelled", 18, { sender_amount: 150n, recipient_amount: 50n }, "2"),
    event("naive-unknown", "future_event", 19, { amount: 999n }, null),
    event("naive-batch", "batch_withdraw_summary", 20, { total_amount: 30n }, null),
    event("naive-counted", "streams_created", 21, { count: 2n }, null),
  ];
  store.ingestPage(events, "21", 21);

  type CashRow = {
    streams_created: bigint; funded: bigint; claimed: bigint; settled: bigint; refunded: bigint;
    cancellations: bigint; withdrawals: bigint;
  };
  const emptyCash = (): CashRow => ({
    streams_created: 0n, funded: 0n, claimed: 0n, settled: 0n, refunded: 0n, cancellations: 0n, withdrawals: 0n,
  });
  const expectedAddresses = new Map<string, CashRow>();
  const expectedAsset = emptyCash();
  const expectedBuckets = new Map<number, CashRow>();
  const streams = new Map<string, { sender: string; recipient: string; refundTarget: string | null }>();
  const addressRow = (address: string, role: string): CashRow => {
    const key = `${address}|${role}|${TOKEN}`;
    const row = expectedAddresses.get(key) ?? emptyCash();
    expectedAddresses.set(key, row);
    return row;
  };
  const bucketFor = (item: DecodedEvent): CashRow => {
    const at = Date.parse(item.ledgerClosedAt);
    const start = Math.floor(at / 10_000) * 10_000;
    const bucket = expectedBuckets.get(start) ?? emptyCash();
    expectedBuckets.set(start, bucket);
    return bucket;
  };
  for (const item of events) {
    const streamId = item.streamId;
    const dim = streamId ? streams.get(streamId) : undefined;
    switch (item.name) {
      case "stream_created": {
        const sender = String(item.data["sender"]);
        const recipient = String(item.data["recipient"]);
        const deposit = BigInt(String(item.data["deposit"]));
        const bucket = bucketFor(item);
        streams.set(streamId!, { sender, recipient, refundTarget: null });
        addressRow(sender, "sender").streams_created += 1n;
        addressRow(sender, "sender").funded += deposit;
        addressRow(recipient, "recipient").streams_created += 1n;
        for (const row of [expectedAsset, bucket]) {
          row.streams_created += 1n;
          row.funded += deposit;
        }
        break;
      }
      case "stream_topped_up": {
        const amount = BigInt(String(item.data["amount"]));
        const bucket = bucketFor(item);
        addressRow(String(item.data["sender"]), "sender").funded += amount;
        expectedAsset.funded += amount;
        bucket.funded += amount;
        break;
      }
      case "rate_change_accepted": {
        const adjustment = BigInt(String(item.data["adjustment"]));
        const amount = adjustment < 0n ? -adjustment : adjustment;
        const measure = adjustment < 0n ? "refunded" : "funded";
        const bucket = bucketFor(item);
        addressRow(dim!.sender, "sender")[measure] += amount;
        expectedAsset[measure] += amount;
        bucket[measure] += amount;
        break;
      }
      case "withdrawn": {
        const amount = BigInt(String(item.data["amount"]));
        const bucket = bucketFor(item);
        addressRow(String(item.data["recipient"]), "recipient").claimed += amount;
        expectedAsset.claimed += amount;
        bucket.claimed += amount;
        bucket.withdrawals += 1n;
        break;
      }
      case "stream_refund_target_changed":
        dim!.refundTarget = String(item.data["new_target"]);
        break;
      case "stream_cancelled": {
        const senderAmount = BigInt(String(item.data["sender_amount"]));
        const recipientAmount = BigInt(String(item.data["recipient_amount"]));
        const bucket = bucketFor(item);
        const refundTo = dim!.refundTarget ?? dim!.sender;
        addressRow(refundTo, refundTo === dim!.sender ? "sender" : "refund").refunded += senderAmount;
        addressRow(dim!.recipient, "recipient").settled += recipientAmount;
        expectedAsset.refunded += senderAmount;
        expectedAsset.settled += recipientAmount;
        bucket.refunded += senderAmount;
        bucket.settled += recipientAmount;
        bucket.cancellations += 1n;
        break;
      }
      default:
        break;
    }
  }

  const measures = ["streams_created", "funded", "claimed", "settled", "refunded"] as const;
  const assertCash = (): void => {
    const actualAddresses = new Map(rows(
      store, "analytics_address_totals",
      "address, role, token, streams_created, funded, claimed, settled, refunded", "address, role, token"
    ).map((row) => [`${row.address}|${row.role}|${row.token}`, row]));
    assert.equal(actualAddresses.size, expectedAddresses.size);
    for (const [key, expected] of expectedAddresses) {
      const actual = actualAddresses.get(key);
      assert.ok(actual, key);
      for (const measure of measures) assert.equal(BigInt(String(actual[measure])), expected[measure], `${key} ${measure}`);
    }
    const [asset] = store.analytics.readAsset(TOKEN);
    assert.ok(asset);
    for (const measure of measures) assert.equal(asset[measure], expectedAsset[measure], `asset ${measure}`);
    assert.equal(asset.escrow_remaining, 0n);
    const actualBuckets = new Map(store.analytics.readBuckets({ token: TOKEN, limit: 100 }).map((row) => [row.bucket_start_ms, row]));
    assert.equal(actualBuckets.size, expectedBuckets.size);
    for (const [start, expected] of expectedBuckets) {
      const actual = actualBuckets.get(start);
      assert.ok(actual, String(start));
      for (const measure of measures) assert.equal(actual[measure], expected[measure], `bucket ${start} ${measure}`);
      assert.equal(actual.cancellations, expected.cancellations);
      assert.equal(actual.withdrawals, expected.withdrawals);
    }
  };

  drain(store.analytics);
  assertCash();
  store.analytics.rebuild("independent naive parity");
  assertCash();
});

test("cancellation refunds follow the configured refund target", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  const refundTarget = "Grefundtarget";
  store.ingest(created());
  store.ingest(event("refund-target-1", "stream_refund_target_changed", 20, { new_target: refundTarget }));
  store.ingest(event("cancel-1", "stream_cancelled", 30, { sender_amount: 700n, recipient_amount: 300n }));
  drain(store.analytics);

  const sender = store.analytics.readAddress(SENDER, { role: "sender" })[0];
  const refund = store.analytics.readAddress(refundTarget, { role: "refund" })[0];
  assert.ok(sender);
  assert.ok(refund);
  assert.equal(sender.refunded, 0n);
  assert.equal(refund.refunded, 700n);
  assert.equal(Object.hasOwn(refund, "escrow_remaining"), false);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.refunded, 700n);
});

test("i128 amounts stay exact through the TEXT accumulator", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  const deposit = (1n << 120n) + 123n;
  store.ingest(created("huge-create", "1", deposit));
  drain(store.analytics);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.funded, deposit);
  const raw = store.db.prepare("SELECT funded FROM analytics_asset_totals WHERE token = ?").get(TOKEN) as { funded: string };
  assert.equal(raw.funded, deposit.toString());
});

test("incremental refresh equals rebuild and journal replay is idempotent", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { batchSize: 2 } } });
  t.after(() => store.close());
  const events = [
    created(),
    event("topup-1", "stream_topped_up", 20, { sender: SENDER, amount: 500n, new_deposit: 1500n }),
    event("withdraw-1", "withdrawn", 30, { recipient: RECIPIENT, amount: 100n, withdrawn_total: 100n }),
    event("pause-1", "stream_paused", 40, { paused_at: BigInt(BASE_SEC + 300) }),
    event("resume-1", "stream_resumed", 50, { new_end_time: BigInt(BASE_SEC + 1200) }),
    event("rate-1", "rate_change_accepted", 60, {
      new_amount_per_second: 2n,
      deposit: 1600n,
      adjustment: 100n,
      effective_from: BigInt(BASE_SEC + 400),
      reserved_at_new_rate: 1600n,
    }),
    event("ownership-1", "ownership_accepted", 70, {
      previous_owner: RECIPIENT,
      new_owner: "Gnewrecipient",
      role: ["Recipient"],
    }),
    event("transfer-1", "sender_transferred", 80, { sender_from: SENDER, sender_to: "Gnewsender", refund_rights_transferred: false }),
    event("cancel-1", "stream_cancelled", 90, { sender_amount: 1200n, recipient_amount: 300n }),
  ];
  store.ingestPage(events, "90", 90);
  drain(store.analytics);
  const incremental = viewSnapshot(store);

  const rebuilt = store.analytics.rebuild("parity test");
  assert.equal(rebuilt.events_read, events.length);
  assert.deepEqual(viewSnapshot(store), incremental);
  assert.equal(store.analytics.stats().events_skipped_unknown, 0);

  store.ingestPage(events, "90", 90);
  assert.equal(store.analytics.refreshOnce(), null);
  assert.deepEqual(viewSnapshot(store), incremental);
});

test("top-ups reprice the original window or only the renegotiated tail", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { batchSize: 1, bucketMs: 1_000 } } });
  t.after(() => store.close());
  store.ingest(created("single-create", "1", 100n));
  store.ingest(event("single-topup", "stream_topped_up", 20, { sender: SENDER, amount: 100n, new_deposit: 200n }));
  store.ingest(created("tail-create", "2", 100n));
  store.ingest(event("tail-rate", "rate_change_accepted", 30, {
    new_amount_per_second: 1n,
    deposit: 100n,
    adjustment: 0n,
    effective_from: BigInt(BASE_SEC + 30),
    reserved_at_new_rate: 70n,
  }, "2"));
  store.ingest(event("tail-topup", "stream_topped_up", 40, { sender: SENDER, amount: 70n, new_deposit: 170n }, "2"));
  drain(store.analytics);

  assert.deepEqual(ladder(store), [
    [BASE_MS, 3n],
    [BASE_MS + 30_000, 1n],
    [BASE_MS + 100_000, -4n],
  ]);
  const dim = store.analytics.readDims().find((row) => row.stream_id === "2");
  assert.ok(dim);
  assert.deepEqual(dim.segments.map((segment) => [segment.allocation, segment.basis_seconds]), [[100n, 100n], [140n, 70n]]);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.rate_per_second, 4n);
});

test("pause and resume leave a real-time gap and preserve future rate segments", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { batchSize: 1, bucketMs: 1_000 } } });
  t.after(() => store.close());
  store.ingest(created());
  store.ingest(event("pause-1", "stream_paused", 20, { paused_at: BigInt(BASE_SEC + 20) }));
  store.ingest(event("resume-1", "stream_resumed", 30, { new_end_time: BigInt(BASE_SEC + 110) }));
  drain(store.analytics);

  assert.deepEqual(ladder(store), [
    [BASE_MS, 10n],
    [BASE_MS + 20_000, -10n],
    [BASE_MS + 30_000, 10n],
    [BASE_MS + 100_000, 0n],
    [BASE_MS + 110_000, -10n],
  ]);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.rate_per_second, 10n);
});

test("resume state survives a batch boundary", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { batchSize: 1, bucketMs: 1_000 } } });
  t.after(() => store.close());
  store.ingest(created("boundary-create"));
  assert.equal(store.analytics.refreshOnce()?.events_read, 1);
  store.ingest(event("boundary-pause", "stream_paused", 20, { paused_at: BigInt(BASE_SEC + 20) }));
  assert.equal(store.analytics.refreshOnce()?.events_read, 1);
  store.ingest(event("boundary-resume", "stream_resumed", 30, { new_end_time: BigInt(BASE_SEC + 110) }));
  assert.equal(store.analytics.refreshOnce()?.events_read, 1);

  const dim = store.analytics.readDims()[0];
  assert.ok(dim);
  assert.equal(dim.status, "active");
  assert.equal(dim.paused_at_ms, null);
  assert.equal(dim.end_ms, BASE_MS + 110_000);
  assert.equal(dim.visible_from_ms, BASE_MS + 30_000);
  assert.deepEqual(ladder(store), [
    [BASE_MS, 10n],
    [BASE_MS + 20_000, -10n],
    [BASE_MS + 30_000, 10n],
    [BASE_MS + 100_000, 0n],
    [BASE_MS + 110_000, -10n],
  ]);
});

test("a top-up while paused rewrites only the live pre-pause schedule", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { bucketMs: 1_000 } } });
  t.after(() => store.close());
  store.ingest(event("paused-topup-create", "stream_created", 0, {
    sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: 100n,
    start_time: BigInt(BASE_SEC), end_time: BigInt(BASE_SEC + 100), cancelable: true,
  }));
  store.ingest(event("paused-topup-pause", "stream_paused", 20, { paused_at: BigInt(BASE_SEC + 20) }));
  store.ingest(event("paused-topup", "stream_topped_up", 30, { sender: SENDER, amount: 100n, new_deposit: 200n }));
  drain(store.analytics);

  assert.deepEqual(ladder(store), [
    [BASE_MS, 2n],
    [BASE_MS + 20_000, -2n],
    [BASE_MS + 100_000, 0n],
  ]);
  const forecast = store.analytics.forecast({ token: TOKEN, atMs: BASE_MS + 30_000, horizonMs: 10_000 });
  assert.equal(forecast.total_projected, "0");
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.rate_per_second, 0n);
});

test("full withdrawal depletes the stream and cancellation recovers its effective stop", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { batchSize: 1, bucketMs: 1_000 } } });
  t.after(() => store.close());
  store.ingest(event("deplete-create", "stream_created", 0, {
    sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: 20n,
    start_time: BigInt(BASE_SEC), end_time: BigInt(BASE_SEC + 20), cancelable: true,
  }));
  store.ingest(event("deplete-withdraw", "withdrawn", 30, { recipient: RECIPIENT, amount: 20n, withdrawn_total: 20n }));
  store.ingest(created("cancel-create", "2", 100n));
  store.ingest(event("cancel-1", "stream_cancelled", 80, { sender_amount: 50n, recipient_amount: 50n }, "2"));
  drain(store.analytics);

  assert.equal(store.analytics.readAsset(TOKEN)[0]?.streams_active, 0n);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.rate_per_second, 0n);
  assert.deepEqual(ladder(store), [
    [BASE_MS, 2n],
    [BASE_MS + 20_000, -1n],
    [BASE_MS + 50_000, -1n],
    [BASE_MS + 100_000, 0n],
  ]);
});

test("sender transfers pin or move refund rights explicitly", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  store.ingest(created("pin-create", "1"));
  store.ingest(event("pin-transfer", "sender_transferred", 20, {
    sender_from: SENDER, sender_to: "Gnewsender", refund_rights_transferred: false,
  }, "1"));
  drain(store.analytics);
  assert.equal(store.analytics.readDims().find((row) => row.stream_id === "1")?.refund_target, SENDER);
  store.ingest(event("pin-cancel", "stream_cancelled", 30, { sender_amount: 1000n, recipient_amount: 0n }, "1"));
  store.ingest(created("move-create", "2"));
  store.ingest(event("move-transfer", "sender_transferred", 40, {
    sender_from: SENDER, sender_to: "Gnewsender", refund_rights_transferred: true,
  }, "2"));
  drain(store.analytics);
  assert.equal(store.analytics.readDims().find((row) => row.stream_id === "2")?.refund_target, "Gnewsender");

  assert.equal(store.analytics.readAddress(SENDER, { role: "refund" })[0]?.refunded, 1000n);
  assert.equal(store.analytics.readAddress("Gnewsender", { role: "sender" })[0]?.refunded, 0n);
});

test("forecasts seed from the ladder and do not apply scheduled changes twice", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { bucketMs: 1_000 } } });
  t.after(() => store.close());
  store.ingest(event("forecast-create-1", "stream_created", 0, {
    sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: 100n,
    start_time: BigInt(BASE_SEC), end_time: BigInt(BASE_SEC + 100), cancelable: true,
  }));
  store.ingest(event("forecast-create-2", "stream_created", 0, {
    sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: 100n,
    start_time: BigInt(BASE_SEC + 50), end_time: BigInt(BASE_SEC + 150), cancelable: true,
  }, "2"));
  drain(store.analytics);

  const forecast = store.analytics.forecast({ token: TOKEN, atMs: BASE_MS + 20_000, horizonMs: 80_000 });
  assert.equal(forecast.total_projected, "130");
  assert.equal(forecast.points.length, 80);
  assert.ok(forecast.points.slice(0, 30).every((point) => point.rate_per_second === "1"));
  assert.ok(forecast.points.slice(30).every((point) => point.rate_per_second === "2"));
  assert.ok(BigInt(forecast.max_error_per_bucket) > 0n);
  const historical = store.analytics.forecast({ token: TOKEN, atMs: BASE_MS - 10_000, horizonMs: 20_000 });
  assert.equal(historical.total_projected, "10");
});

test("forecasts retain rate activity that nets out inside a public bucket", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { bucketMs: 3_600_000 } } });
  t.after(() => store.close());
  store.ingest(event("coarse-create", "stream_created", 0, {
    sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: 100n,
    start_time: BigInt(BASE_SEC), end_time: BigInt(BASE_SEC + 100), cancelable: true,
  }));
  store.ingest(event("coarse-cancel", "stream_cancelled", 20, { sender_amount: 50n, recipient_amount: 50n }));
  drain(store.analytics);

  assert.deepEqual(ladder(store), [[BASE_MS, 0n]]);
  const forecast = store.analytics.forecast({ token: TOKEN, atMs: BASE_MS, horizonMs: 80_000 });
  assert.equal(forecast.total_projected, "50");
  assert.ok(forecast.points.slice(0, 50).every((point) => point.rate_per_second === "1"));
  assert.ok(forecast.points.slice(50).every((point) => point.rate_per_second === "0"));
  store.analytics.rebuild("exact-rate parity");
  assert.equal(store.analytics.forecast({ token: TOKEN, atMs: BASE_MS, horizonMs: 80_000 }).total_projected, "50");
});

test("forecasts follow whole-second contract accrual at millisecond boundaries", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { bucketMs: 3_600_000 } } });
  t.after(() => store.close());
  store.ingest(event("subsecond-create", "stream_created", 0, {
    sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: 1000n,
    start_time: BigInt(BASE_SEC), end_time: BigInt(BASE_SEC + 1), cancelable: true,
  }));
  drain(store.analytics);

  const crossing = store.analytics.forecast({ token: TOKEN, atMs: BASE_MS + 999, horizonMs: 1 });
  assert.equal(crossing.total_projected, "1000");
  assert.ok(BigInt(crossing.max_error_per_bucket) >= 0n);
  const after = store.analytics.forecast({ token: TOKEN, atMs: BASE_MS + 1000, horizonMs: 1 });
  assert.equal(after.total_projected, "0");
});

test("fractional forecast rates stay within the contract accrual error bound", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { bucketMs: 1_000 } } });
  t.after(() => store.close());
  store.ingest(event("fractional-create", "stream_created", 0, {
    sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: 100n,
    start_time: BigInt(BASE_SEC), end_time: BigInt(BASE_SEC + 300), cancelable: true,
  }));
  drain(store.analytics);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.rate_per_second, 0n);

  const forecast = store.analytics.forecast({ token: TOKEN, atMs: BASE_MS, horizonMs: 300_000 });
  const bound = BigInt(forecast.max_error_per_bucket);
  assert.ok(bound > 0n);
  assert.equal(forecast.points.length, 300);
  assert.ok(forecast.points.every((point) => point.rate_per_second === "0.333333333333"));
  const accruedAt = (atMs: number): bigint => {
    const elapsed = BigInt(Math.max(0, Math.floor(atMs / 1000) - BASE_SEC));
    return (100n * elapsed) / 300n;
  };
  for (const point of forecast.points) {
    const exact = accruedAt(point.bucket_start_ms + 1_000) - accruedAt(point.bucket_start_ms);
    const error = BigInt(point.projected) > exact
      ? BigInt(point.projected) - exact
      : exact - BigInt(point.projected);
    assert.ok(error <= bound, `${point.bucket_start_ms}: ${error} exceeds ${bound}`);
  }
  assert.ok(BigInt(forecast.total_projected) <= 100n);
});

test("late scheduled creation preserves and backfills the contract start time", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { bucketMs: 1_000 } } });
  t.after(() => store.close());
  store.ingest(event("late-create", "stream_created", 40, {
    sender: SENDER,
    recipient: RECIPIENT,
    token: TOKEN,
    deposit: 100n,
    start_time: BigInt(BASE_SEC),
    end_time: BigInt(BASE_SEC + 100),
    cancelable: true,
  }));
  drain(store.analytics);

  assert.equal(store.analytics.readDims()[0]?.visible_from_ms, BASE_MS);
  assert.deepEqual(ladder(store), [[BASE_MS, 1n], [BASE_MS + 100_000, -1n]]);
  const forecast = store.analytics.forecast({ token: TOKEN, atMs: BASE_MS + 20_000, horizonMs: 20_000 });
  assert.equal(forecast.total_projected, "20");
});

test("expired schedules project nothing while nominal totals remain event-driven", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { bucketMs: 1_000 } } });
  t.after(() => store.close());
  store.ingest(event("expired-create", "stream_created", 0, {
    sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: 100n,
    start_time: BigInt(BASE_SEC), end_time: BigInt(BASE_SEC + 100), cancelable: true,
  }));
  drain(store.analytics);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.rate_per_second, 1n);

  const forecast = store.analytics.forecast({ token: TOKEN, atMs: BASE_MS + 200_000, horizonMs: 10_000 });
  assert.equal(forecast.total_projected, "0");
  assert.equal(forecast.points.length, 10);
  assert.ok(forecast.points.every((point) => point.rate_per_second === "0" && point.projected === "0"));
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.rate_per_second, 1n);
});

test("a database without complete event history fails closed", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "streampay-analytics-history-"));
  const path = join(directory, "indexer.sqlite");
  const store = new StreamStore(path);
  store.setState("cursor", "12345");
  store.close();
  const db = new Database(path);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.prepare("DELETE FROM analytics_counters WHERE key = ?").run(ANALYTICS_HISTORY_KEY);
  assert.throws(() => new AnalyticsStore(db, new OutboxStore(db)), /Reindex into a fresh database/);
  db.prepare("DELETE FROM analytics_counters WHERE key = ?").run(ANALYTICS_HISTORY_START_LEDGER_KEY);
  db.prepare("INSERT INTO analytics_counters(key, value) VALUES (?, ?)")
    .run(ANALYTICS_HISTORY_KEY, "1");
  assert.throws(() => new AnalyticsStore(db, new OutboxStore(db)), /marker has no start ledger/);
  db.prepare("INSERT INTO analytics_counters(key, value) VALUES (?, ?)")
    .run(ANALYTICS_HISTORY_START_LEDGER_KEY, "1");
  db.prepare("UPDATE analytics_counters SET value = ? WHERE key = ?").run("invalid", ANALYTICS_HISTORY_START_LEDGER_KEY);
  assert.throws(() => new AnalyticsStore(db, new OutboxStore(db)), /start ledger must be a positive safe integer/);
  db.prepare("UPDATE analytics_counters SET value = ? WHERE key = ?").run("0", ANALYTICS_HISTORY_START_LEDGER_KEY);
  assert.throws(() => new AnalyticsStore(db, new OutboxStore(db)), /start ledger must be a positive safe integer/);
  db.prepare("UPDATE analytics_counters SET value = ? WHERE key = ?").run("1", ANALYTICS_HISTORY_START_LEDGER_KEY);
  assert.throws(
    () => new AnalyticsStore(db, new OutboxStore(db), { historyStartLedger: 2 }),
    /start ledger 1 does not match configured START_LEDGER 2/
  );
  assert.doesNotThrow(() => new AnalyticsStore(db, new OutboxStore(db), { historyStartLedger: 1 }));
  db.prepare("DELETE FROM analytics_counters WHERE key = ?").run(ANALYTICS_HISTORY_KEY);
  const disabled = new AnalyticsStore(db, new OutboxStore(db), { certifyHistory: false });
  assert.equal(disabled.snapshot().history_ready, false);
  assert.throws(() => disabled.refreshOnce(), /history is not certified/);
});

test("a crash inside a refresh transaction leaves no partial rows or watermark", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  store.ingest(created());
  assert.throws(() => {
    store.db.transaction(() => {
      store.analytics.refreshOnce();
      throw new Error("simulated crash");
    })();
  }, /simulated crash/);
  assert.equal(store.analytics.appliedSeq(), 0);
  assert.equal(store.analytics.watermark("asset_totals").rows, 0);

  store.analytics.refreshOnce();
  assert.equal(store.analytics.appliedSeq(), 1);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.funded, 1000n);
});

test("a second connection cannot apply the same refresh batch twice", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "streampay-analytics-lock-"));
  const path = join(directory, "indexer.sqlite");
  const store = new StreamStore(path);
  const competingDb = new Database(path);
  competingDb.pragma("busy_timeout = 0");
  const competing = new AnalyticsStore(competingDb, new OutboxStore(competingDb));
  t.after(() => {
    competingDb.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.ingest(created());
  assert.equal(competing.appliedSeq(), 0);
  store.db.function("attempt_competing_refresh", () => {
    assert.throws(() => competing.refreshOnce(), /database is locked/);
    return 0;
  });
  store.db.exec(`
    CREATE TRIGGER attempt_competing_refresh
    BEFORE INSERT ON analytics_asset_totals
    BEGIN SELECT attempt_competing_refresh(); END;
  `);

  const batch = store.analytics.refreshOnce();
  assert.equal(batch?.applied, 1);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.funded, 1000n);
  assert.equal(store.analytics.appliedSeq(), 1);
  assert.equal(store.analytics.refreshOnce(), null);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.funded, 1000n);
});

test("operational snapshots never mix watermarks from different commits", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "streampay-analytics-snapshot-"));
  const path = join(directory, "indexer.sqlite");
  const store = new StreamStore(path);
  const competingDb = new Database(path);
  competingDb.pragma("busy_timeout = 0");
  const competing = new AnalyticsStore(competingDb, new OutboxStore(competingDb));
  t.after(() => {
    competingDb.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.ingest(created());
  store.analytics.refreshOnce();
  store.ingest(event("snapshot-topup", "stream_topped_up", 20, {
    sender: SENDER,
    amount: 500n,
    new_deposit: 1500n,
  }));

  let tipReads = 0;
  const journal: JournalSource = {
    journalAfterSeq: (afterSeq, limit) => store.outbox.journalAfterSeq(afterSeq, limit),
    journalTip: () => {
      const tip = store.outbox.journalTip();
      tipReads += 1;
      if (tipReads === 1) competing.refreshOnce();
      return tip;
    },
  };
  const observing = new AnalyticsStore(store.db, journal);
  const snapshot = observing.snapshot();

  assert.equal(snapshot.journal_seq, 2);
  assert.equal(snapshot.stats.watermark_seq, 1);
  assert.equal(snapshot.stats.lag_events, 1);
  assert.ok(snapshot.views.every((entry) => entry.watermark.last_seq === 1 && entry.staleness.journal_seq === 2));
  assert.equal(store.analytics.appliedSeq(), 2);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.funded, 1500n);
});

test("a concurrent retraction cannot be cleared by a rebuild that did not see it", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "streampay-analytics-rebuild-lock-"));
  const path = join(directory, "indexer.sqlite");
  const store = new StreamStore(path);
  const competingDb = new Database(path);
  competingDb.pragma("busy_timeout = 0");
  const competingOutbox = new OutboxStore(competingDb);
  t.after(() => {
    competingDb.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.ingest(created());
  store.ingest(event("locked-withdraw", "withdrawn", 20, { recipient: RECIPIENT, amount: 100n, withdrawn_total: 100n }));
  drain(store.analytics);
  store.db.function("attempt_competing_retraction", () => {
    assert.throws(() => competingOutbox.retractAfterLedger(10, "blocked reorg"), /database is locked/);
    return 0;
  });
  store.db.exec(`
    CREATE TRIGGER attempt_competing_retraction
    BEFORE INSERT ON analytics_asset_totals
    BEGIN SELECT attempt_competing_retraction(); END;
  `);

  store.analytics.rebuild("concurrency test");
  assert.equal(store.outbox.getEventBySeq(2)?.retracted_at, null);
  assert.equal(store.analytics.isDirty, false);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.claimed, 100n);

  store.db.exec("DROP TRIGGER attempt_competing_retraction");
  store.outbox.retractAfterLedger(10, "post-rebuild reorg");
  assert.equal(store.analytics.isDirty, true);
  const blocked = await store.analytics.readGated("asset_totals", {}, () => store.analytics.readAsset(TOKEN));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.staleness.dirty, true);
  store.analytics.refreshOnce();
  assert.equal(store.analytics.isDirty, false);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.claimed, 0n);
});

test("a reorg retraction invalidates reads and rebuilds from the surviving journal", async (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  store.ingest(created());
  store.ingest(event("withdraw-1", "withdrawn", 20, { recipient: RECIPIENT, amount: 100n, withdrawn_total: 100n }));
  drain(store.analytics);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.claimed, 100n);

  store.outbox.retractAfterLedger(10, "test reorg");
  const blocked = await store.analytics.readGated("asset_totals", {}, () => store.analytics.readAsset(TOKEN));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.staleness.dirty, true);

  store.analytics.refreshOnce();
  assert.equal(store.analytics.isDirty, false);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.claimed, 0n);
  assert.equal(store.analytics.appliedSeq(), 1);
  assert.equal(store.analytics.watermark("asset_totals").last_ledger, 10);
  assert.equal(store.analytics.stats().rebuilds, 1);
});

test("reorg invalidation commits with retraction and survives restart", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "streampay-analytics-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "indexer.sqlite");
  {
    const store = new StreamStore(path);
    try {
      store.ingest(created());
      store.ingest(event("withdraw-1", "withdrawn", 20, { recipient: RECIPIENT, amount: 100n, withdrawn_total: 100n }));
      drain(store.analytics);
      assert.throws(() => {
        store.db.transaction(() => {
          store.outbox.retractAfterLedger(10, "rolled back reorg");
          throw new Error("simulated crash");
        })();
      }, /simulated crash/);
      assert.equal(store.analytics.isDirty, false);
      assert.equal(store.analytics.readAsset(TOKEN)[0]?.claimed, 100n);
      store.outbox.retractAfterLedger(10, "committed reorg");
      assert.equal(store.analytics.isDirty, true);
    } finally {
      store.close();
    }
  }

  const reopened = new StreamStore(path);
  try {
    assert.equal(reopened.analytics.isDirty, true);
    const blocked = await reopened.analytics.readGated("asset_totals", {}, () => reopened.analytics.readAsset(TOKEN));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.staleness.dirty, true);
    reopened.analytics.refreshOnce();
    assert.equal(reopened.analytics.isDirty, false);
    assert.equal(reopened.analytics.readAsset(TOKEN)[0]?.claimed, 0n);
    assert.equal(reopened.analytics.stats().last_rebuild_reason, "reorg_retracted above ledger 10 (committed reorg)");
  } finally {
    reopened.close();
  }
});

test("batch summaries are counted without pricing their amounts twice", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  store.ingest(created());
  store.ingest(event("withdraw-1", "withdrawn", 20, { recipient: RECIPIENT, amount: 200n, withdrawn_total: 200n }));
  store.ingest(event("batch-1", "batch_withdraw_summary", 21, { total_amount: 200n }, null));
  store.ingest(event("batch-created", "streams_created", 22, { count: 1n }, null));
  drain(store.analytics);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.claimed, 200n);
  assert.equal(store.analytics.stats().events_counted_only, 2);
});

test("staleness honors the SLO and gated reads block only until the writer catches up", async (t) => {
  let now = BASE_MS;
  const store = new StreamStore(":memory:", {
    analytics: { config: { sloMs: 1_000, maxWaitMs: 100, waitPollMs: 1 }, now: () => now },
  });
  t.after(() => store.close());
  store.ingest(created());
  store.analytics.refreshOnce();
  now += 20_000;
  assert.equal(store.analytics.staleness("asset_totals").in_slo, false);

  store.ingest(event("withdraw-1", "withdrawn", 20, { recipient: RECIPIENT, amount: 100n, withdrawn_total: 100n }));
  const timedOut = await store.analytics.readGated("asset_totals", { minLedger: 20, waitMs: 5 }, () => store.analytics.readAsset(TOKEN));
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, "waited_out");

  const refresh = setImmediate(() => store.analytics.refreshOnce());
  try {
    const served = await store.analytics.readGated("asset_totals", { minLedger: 20, waitMs: 100 }, () => store.analytics.readAsset(TOKEN));
    assert.equal(served.ok, true);
    assert.equal(served.data?.[0]?.claimed, 100n);
  } finally {
    clearImmediate(refresh);
  }
});

test("the refresh worker enforces a non-default per-tick throughput budget", (t) => {
  const store = new StreamStore(":memory:", {
    analytics: { config: { batchSize: 500, refreshIntervalMs: 100, throughputBudgetPerSecond: 100 } },
  });
  t.after(() => store.close());
  const insert = store.db.prepare(
    `INSERT INTO outbox_events (idempotency_key, event_id, stream_id, name, ledger, ledger_cursor, payload, ingested_at)
     VALUES (?, ?, ?, 'stream_created', 10, ?, ?, ?)`
  );
  const payload = JSON.stringify({
    sender: SENDER,
    recipient: RECIPIENT,
    token: TOKEN,
    deposit: "1000",
    start_time: String(BASE_SEC),
    end_time: String(BASE_SEC + 100),
  });
  store.db.transaction(() => {
    for (let i = 0; i < 25; i += 1) {
      insert.run(`budget-${i}`, `budget-event-${i}`, String(i + 1), String(i + 1), payload, new Date(BASE_MS).toISOString());
    }
  })();

  const refresher = new AnalyticsRefresher(store.analytics, new AnalyticsMetrics());
  assert.equal(refresher.tick().events_read, 10);
  assert.equal(refresher.tick().events_read, 10);
  assert.equal(refresher.tick().events_read, 5);
  assert.equal(refresher.tick().events_read, 0);
  assert.equal(store.analytics.appliedSeq(), 25);
  assert.equal(store.analytics.readAsset(TOKEN)[0]?.streams_created, 25n);
  assert.equal(store.analytics.watermark("asset_totals").rows, 1);
  assert.equal(refresher.stats().ticks, 4);
  assert.equal(refresher.stats().events_read, 25);
});

test("metrics and view reads expose aggregates, never per-stream identifiers", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  store.ingest(created());
  drain(store.analytics);
  const exposition = new AnalyticsMetrics().render(store.analytics.snapshot());
  assert.equal(exposition.includes(SENDER), false);
  assert.equal(exposition.includes(RECIPIENT), false);
  assert.equal(exposition.includes(TOKEN), false);
  assert.equal(exposition.includes('"stream_id"'), false);
  const [asset] = store.analytics.readAsset(TOKEN);
  assert.ok(asset);
  assert.equal(Object.hasOwn(asset, "stream_id"), false);
  assert.equal(Object.hasOwn(asset, "deposit"), false);
  assert.deepEqual(store.analytics.snapshot().views.map((entry) => entry.view), [...VIEW_NAMES]);
});

test("analytics HTTP surface serializes amounts and enforces freshness", async (t) => {
  const sender = `G${"A".repeat(55)}`;
  const token = `C${"B".repeat(55)}`;
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  store.ingest(event("http-create", "stream_created", 10, {
    sender,
    recipient: `G${"C".repeat(55)}`,
    token,
    deposit: 1000n,
    start_time: BigInt(BASE_SEC),
    end_time: BigInt(BASE_SEC + 100),
  }));
  const metrics = new AnalyticsMetrics();
  const refresher = new AnalyticsRefresher(store.analytics, metrics);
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
    { refresher, metrics, apiToken: "analytics-test-token", mutationRateLimitPerSecond: 2, trustProxyHops: 1 }
  );
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  const request = async (path: string, init?: RequestInit, authenticate = true): Promise<{ status: number; text: string; json: Record<string, unknown> }> => {
    const headers = new Headers(init?.headers);
    if (!headers.has("x-forwarded-for")) headers.set("x-forwarded-for", "203.0.113.10");
    if (authenticate) headers.set("authorization", "Bearer analytics-test-token");
    const response = await fetch(`${base}${path}`, { ...init, headers });
    const text = await response.text();
    return { status: response.status, text, json: text.startsWith("{") ? JSON.parse(text) as Record<string, unknown> : {} };
  };

  assert.equal((await request("/api/analytics/views", undefined, false)).status, 401);
  assert.equal((await request("/api/analytics/refresh", { method: "POST" }, false)).status, 401);
  assert.equal((await request("/api/analytics/refresh", { method: "POST" })).status, 200);
  const views = await request("/api/analytics/views");
  assert.equal(views.status, 200);
  assert.equal((views.json["views"] as unknown[]).length, VIEW_NAMES.length);

  const assets = await request(`/api/analytics/assets?token=${token}`);
  assert.equal(assets.status, 200);
  const assetRows = assets.json["data"] as Array<Record<string, unknown>>;
  assert.equal(assetRows[0]?.["funded"], "1000");
  assert.equal(Object.hasOwn(assetRows[0]!, "stream_id"), false);

  assert.equal((await request(`/api/analytics/addresses/${sender}`)).status, 200);
  assert.equal((await request("/api/analytics/accrual")).status, 200);
  const forecast = await request(`/api/analytics/forecast?token=${token}&at_ms=${BASE_MS}&horizon_ms=3600000`);
  assert.equal(forecast.status, 200);
  assert.equal(typeof (forecast.json["data"] as Record<string, unknown>)["total_projected"], "string");
  assert.equal((await request(`/api/analytics/forecast?token=${token}&at_ms=0&horizon_ms=36000000001`)).status, 400);
  assert.equal((await request(`/api/analytics/forecast?token=${token}&at_ms=9007199254740991&horizon_ms=1`)).status, 400);
  assert.equal((await request("/api/analytics/rebuild", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reason: "http test" }),
  })).status, 200);
  assert.equal((await request("/api/analytics/refresh/stats")).status, 200);
  const otherClient = await request("/api/analytics/refresh", {
    method: "POST",
    headers: { "x-forwarded-for": "203.0.113.11" },
  });
  assert.equal(otherClient.status, 200);
  const throttled = await request("/api/analytics/refresh", { method: "POST" });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.json["code"], "rate_limited");

  const exposition = await request("/metrics");
  assert.equal(exposition.status, 200);
  assert.match(exposition.text, /streampay_analytics_watermark_seq/);
  assert.equal(exposition.text.includes(sender), false);
  assert.equal(exposition.text.includes(token), false);

  store.ingest(event("http-withdraw", "withdrawn", 20, {
    recipient: `G${"C".repeat(55)}`,
    amount: 100n,
    withdrawn_total: 100n,
  }));
  const stale = await request("/api/analytics/assets?max_lag_events=0&wait_ms=0");
  assert.equal(stale.status, 503);
  assert.equal(stale.json["code"], "stale_view");
  assert.equal((await request("/api/analytics/assets?min_ledger=nope")).status, 400);

  // Cohort endpoints apply the same auth, freshness gates and suppression.
  assert.equal((await request("/api/analytics/cohorts/retention", undefined, false)).status, 401);
  const retention = await request(`/api/analytics/cohorts/retention?granularity=week&token=${token}`);
  assert.equal(retention.status, 200);
  const retentionData = retention.json["data"] as Record<string, unknown>;
  assert.equal(retentionData["schema_version"], "streampay.cohort-export/v1");
  const retentionRows = retentionData["rows"] as Array<Record<string, unknown>>;
  assert.ok(retentionRows.length > 0);
  assert.equal(retentionRows[0]?.["suppressed"], true);
  assert.equal(retentionRows[0]?.["active_count"], null);
  const funnel = await request(`/api/analytics/cohorts/funnel?granularity=week&format=json&token=${token}`);
  assert.equal(funnel.status, 200);
  assert.equal((funnel.json["data"] as Record<string, unknown>)["schema_version"], "streampay.cohort-export/v1");
  const retentionCsv = await request(`/api/analytics/cohorts/retention?granularity=month&format=csv&token=${token}`);
  assert.equal(retentionCsv.status, 200);
  assert.ok(retentionCsv.text.startsWith("schema_version,granularity,kind,token,cohort_start_ms,period_index,cohort_size,active_count,claiming_count,active_rate,claiming_rate,partial_period,suppressed\n"));
  const funnelCsv = await request(`/api/analytics/cohorts/funnel?format=csv&token=${token}`);
  assert.equal(funnelCsv.status, 200);
  assert.ok(funnelCsv.text.startsWith("schema_version,granularity,token,cohort_start_ms,cohort_size,streams_created,streams_first_claimed,streams_completed,streams_cancelled,streams_expired,streams_active,conversion_created_to_first_claim,conversion_first_claim_to_completed,completion_rate,cancellation_rate,median_time_to_first_claim_ms,partial_period,suppressed\n"));
  assert.equal((await request("/api/analytics/cohorts/retention?granularity=day")).status, 400);
  assert.equal((await request("/api/analytics/cohorts/retention?periods=0")).status, 400);
  assert.equal((await request("/api/analytics/cohorts/retention?kind=payer")).status, 400);
  assert.equal((await request("/api/analytics/cohorts/funnel?format=xml")).status, 400);
  const staleCohort = await request("/api/analytics/cohorts/retention?max_lag_events=0&wait_ms=0");
  assert.equal(staleCohort.status, 503);
  assert.equal(staleCohort.json["code"], "stale_view");
});

const DAY_SEC = 86_400;

function timedEvent(
  id: string,
  name: string,
  ledger: number,
  atSec: number,
  data: Record<string, EventValue>,
  streamId: string | null = "1"
): DecodedEvent {
  return { ...event(id, name, ledger, data, streamId), ledgerClosedAt: new Date(atSec * 1000).toISOString() };
}

function cohortFixture(): DecodedEvent[] {
  const senderA = "GsenderA";
  const senderB = "GsenderB";
  const recipient1 = "Grecipient1";
  const recipient2 = "Grecipient2";
  return [
    timedEvent("coh-create-1", "stream_created", 10, BASE_SEC, {
      sender: senderA, recipient: recipient1, token: TOKEN, deposit: 100n,
      start_time: BigInt(BASE_SEC), end_time: BigInt(BASE_SEC + 100 * DAY_SEC), cancelable: true,
    }, "1"),
    timedEvent("coh-create-2", "stream_created", 11, BASE_SEC + 60, {
      sender: senderA, recipient: recipient2, token: TOKEN, deposit: 200n,
      start_time: BigInt(BASE_SEC), end_time: BigInt(BASE_SEC + 100 * DAY_SEC), cancelable: true,
    }, "2"),
    timedEvent("coh-withdraw-1", "withdrawn", 12, BASE_SEC + 7 * DAY_SEC, {
      recipient: recipient1, amount: 40n, withdrawn_total: 40n,
    }, "1"),
    timedEvent("coh-cancel-2", "stream_cancelled", 13, BASE_SEC + 7 * DAY_SEC + 3600, {
      sender_amount: 100n, recipient_amount: 100n,
    }, "2"),
    timedEvent("coh-create-3", "stream_created", 14, BASE_SEC + 7 * DAY_SEC + 7200, {
      sender: senderB, recipient: recipient2, token: TOKEN, deposit: 50n,
      start_time: BigInt(BASE_SEC + 7 * DAY_SEC), end_time: BigInt(BASE_SEC + 20 * DAY_SEC), cancelable: true,
    }, "3"),
    timedEvent("coh-withdraw-2", "withdrawn", 15, BASE_SEC + 14 * DAY_SEC, {
      recipient: recipient1, amount: 60n, withdrawn_total: 100n,
    }, "1"),
    timedEvent("coh-unknown", "future_event", 16, BASE_SEC + 28 * DAY_SEC, { amount: 999n }, null),
    timedEvent("coh-batch", "streams_created", 17, BASE_SEC + 28 * DAY_SEC, { count: 1n }, null),
  ];
}

function cohortSnapshot(store: StreamStore): Record<string, Record<string, unknown>[]> {
  return {
    members: rows(store, "analytics_cohort_members", "kind, entity_id, token, first_activity_ms, first_seq", "kind, entity_id, token"),
    streams: rows(
      store,
      "analytics_cohort_streams",
      "stream_id, token, sender, recipient, created_ms, created_seq, first_claim_ms, first_claim_delay_ms, deposit, end_ms, outcome, terminal_ms, last_activity_ms",
      "stream_id",
    ),
    activity: rows(
      store,
      "analytics_cohort_activity",
      "granularity, kind, token, entity_id, cohort_start_ms, period_index, active, claiming",
      "granularity, kind, token, entity_id, period_index",
    ),
    retention: rows(
      store,
      "analytics_cohort_retention",
      "granularity, kind, token, cohort_start_ms, period_index, active_count, claiming_count",
      "granularity, kind, token, cohort_start_ms, period_index",
    ),
  };
}

test("cohort assignment, retention, funnel, censoring and exact median follow definitions", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { cohortMinSize: 1 } } });
  t.after(() => store.close());
  store.ingestPage(cohortFixture(), "17", 17);
  drain(store.analytics);
  assert.equal(store.analytics.stats().events_skipped_unknown, 1);
  assert.equal(store.analytics.stats().events_counted_only, 1);

  const week0 = cohortStart(BASE_MS, "week");
  const week1 = cohortStart((BASE_SEC + 7 * DAY_SEC) * 1000, "week");
  const month0 = cohortStart(BASE_MS, "month");
  assert.equal(week0, BASE_MS);
  assert.equal(month0, BASE_MS);

  const retention = store.analytics.readCohortRetention({ granularity: "week", token: TOKEN, kind: "recipient", periods: 6 });
  assert.equal(retention.cohorts, 1);
  const recipientRows = retention.rows.filter((row) => row.kind === "recipient");
  // R2 has streams from two senders but is counted once, in its Jan 1 cohort.
  assert.ok(recipientRows.every((row) => row.cohort_start_ms === week0));
  assert.equal(recipientRows[0]?.cohort_size, 2);
  const byPeriod = (index: number) => recipientRows.find((row) => row.period_index === index)!;
  assert.equal(byPeriod(0).active_count, 2);
  assert.equal(byPeriod(0).claiming_count, 0);
  assert.equal(byPeriod(0).partial_period, false);
  assert.equal(byPeriod(1).active_count, 2);
  assert.equal(byPeriod(1).claiming_count, 2);
  assert.equal(byPeriod(1).active_rate, "1.000000");
  assert.equal(byPeriod(2).active_count, 1);
  assert.equal(byPeriod(2).claiming_count, 1);
  assert.equal(byPeriod(2).claiming_rate, "0.500000");
  assert.equal(byPeriod(3).active_count, 0);
  assert.equal(byPeriod(3).active_rate, "0.000000");
  // Period 4 (Jan 29 - Feb 5) is still open at the watermark: censored, not 0%.
  assert.equal(byPeriod(4).partial_period, true);
  assert.equal(byPeriod(4).active_count, null);
  assert.equal(byPeriod(4).claiming_count, null);
  assert.equal(byPeriod(4).active_rate, null);

  const senders = store.analytics.readCohortRetention({ granularity: "week", token: TOKEN, kind: "sender", periods: 2 });
  assert.equal(senders.cohorts, 2);
  assert.equal(senders.rows.find((row) => row.cohort_start_ms === week0 && row.period_index === 0)?.cohort_size, 1);
  assert.equal(senders.rows.find((row) => row.cohort_start_ms === week1 && row.period_index === 0)?.cohort_size, 1);

  const funnelWeek = store.analytics.readCohortFunnel({ granularity: "week", token: TOKEN });
  const coh0 = funnelWeek.rows.find((row) => row.cohort_start_ms === week0);
  assert.ok(coh0);
  assert.equal(coh0.streams_created, 2);
  assert.equal(coh0.streams_first_claimed, 1);
  assert.equal(coh0.streams_completed, 1);
  assert.equal(coh0.streams_cancelled, 1);
  assert.equal(coh0.streams_expired, 0);
  assert.equal(coh0.streams_active, 0);
  assert.equal(coh0.conversion_created_to_first_claim, "0.500000");
  assert.equal(coh0.conversion_first_claim_to_completed, "1.000000");
  assert.equal(coh0.completion_rate, "0.500000");
  assert.equal(coh0.cancellation_rate, "0.500000");
  assert.equal(coh0.median_time_to_first_claim_ms, String(7 * DAY_SEC * 1000));
  assert.equal(coh0.partial_period, false);
  const coh1 = funnelWeek.rows.find((row) => row.cohort_start_ms === week1);
  assert.ok(coh1);
  assert.equal(coh1.streams_created, 1);
  assert.equal(coh1.streams_expired, 1);
  assert.equal(coh1.completion_rate, "0.000000");
  assert.equal(coh1.median_time_to_first_claim_ms, null);

  const funnelMonth = store.analytics.readCohortFunnel({ granularity: "month", token: TOKEN });
  assert.equal(funnelMonth.rows.length, 1);
  const monthRow = funnelMonth.rows[0]!;
  assert.equal(monthRow.cohort_start_ms, month0);
  assert.equal(monthRow.streams_created, 3);
  assert.equal(monthRow.streams_completed, 1);
  assert.equal(monthRow.streams_cancelled, 1);
  assert.equal(monthRow.streams_expired, 1);
  assert.equal(monthRow.completion_rate, "0.333333");
  assert.equal(monthRow.partial_period, true);
});

test("cohort incremental refresh equals rebuild after replayed journal pages", (t) => {
  const store = new StreamStore(":memory:", {
    analytics: { config: { batchSize: 1, cohortMinSize: 1 } },
  });
  t.after(() => store.close());
  store.ingestPage(cohortFixture(), "17", 17);
  drain(store.analytics);
  const incremental = cohortSnapshot(store);
  assert.ok(incremental.retention.length > 0);
  store.analytics.rebuild("cohort parity check");
  assert.deepEqual(cohortSnapshot(store), incremental);
});

test("retracting a cohort-defining first event recomputes membership on rebuild", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { cohortMinSize: 1 } } });
  t.after(() => store.close());
  const sender = "GsenderX";
  const recipient = "GrecipientX";
  store.ingest(timedEvent("reorg-first", "stream_created", 10, BASE_SEC + 8 * DAY_SEC, {
    sender, recipient, token: TOKEN, deposit: 100n,
    start_time: BigInt(BASE_SEC + 8 * DAY_SEC), end_time: BigInt(BASE_SEC + 20 * DAY_SEC), cancelable: true,
  }, "1"));
  drain(store.analytics);
  const firstCohort = cohortStart((BASE_SEC + 8 * DAY_SEC) * 1000, "week");
  const before = store.analytics.readCohortRetention({ granularity: "week", token: TOKEN, kind: "recipient", periods: 1 });
  assert.equal(before.rows[0]?.cohort_start_ms, firstCohort);

  store.outbox.retractAfterLedger(5, "reorg removed first activity");
  store.ingest(timedEvent("reorg-second", "stream_created", 20, BASE_SEC + 22 * DAY_SEC, {
    sender, recipient, token: TOKEN, deposit: 100n,
    start_time: BigInt(BASE_SEC + 22 * DAY_SEC), end_time: BigInt(BASE_SEC + 30 * DAY_SEC), cancelable: true,
  }, "2"));
  drain(store.analytics);
  const secondCohort = cohortStart((BASE_SEC + 22 * DAY_SEC) * 1000, "week");
  const after = store.analytics.readCohortRetention({ granularity: "week", token: TOKEN, kind: "recipient", periods: 1 });
  assert.equal(after.cohorts, 1);
  assert.equal(after.rows[0]?.cohort_start_ms, secondCohort);
  const member = rows(store, "analytics_cohort_members", "entity_id, first_activity_ms", "entity_id")
    .find((row) => row.entity_id === recipient);
  assert.equal(member?.first_activity_ms, (BASE_SEC + 22 * DAY_SEC) * 1000);
});

test("small cohorts are suppressed for retention and funnel exports", (t) => {
  const store = new StreamStore(":memory:", { analytics: { config: { cohortMinSize: 2 } } });
  t.after(() => store.close());
  const make = (id: string, streamId: string, ledger: number, sender: string, recipient: string, atSec: number) =>
    timedEvent(id, "stream_created", ledger, atSec, {
      sender, recipient, token: TOKEN, deposit: 100n,
      start_time: BigInt(Math.floor(atSec)), end_time: BigInt(Math.floor(atSec) + DAY_SEC), cancelable: true,
    }, streamId);
  store.ingestPage([
    make("sup-1", "1", 10, "Gs1", "Gr1", BASE_SEC),
    make("sup-2", "2", 11, "Gs2", "Gr2", BASE_SEC + 60),
    make("sup-3", "3", 12, "Gs3", "Gr3", BASE_SEC + 7 * DAY_SEC),
  ], "12", 12);
  drain(store.analytics);

  const retention = store.analytics.readCohortRetention({ granularity: "week", token: TOKEN, periods: 2 });
  const week0 = cohortStart(BASE_MS, "week");
  const week1 = cohortStart((BASE_SEC + 7 * DAY_SEC) * 1000, "week");
  const big = retention.rows.filter((row) => row.cohort_start_ms === week0 && row.kind === "recipient");
  assert.equal(big[0]?.suppressed, false);
  assert.equal(big[0]?.cohort_size, 2);
  assert.equal(big[0]?.active_count, 2);
  const small = retention.rows.filter((row) => row.cohort_start_ms === week1 && row.kind === "recipient");
  assert.equal(small[0]?.suppressed, true);
  assert.equal(small[0]?.cohort_size, null);
  assert.equal(small[0]?.active_count, null);
  assert.equal(small[0]?.active_rate, null);

  const funnel = store.analytics.readCohortFunnel({ granularity: "week", token: TOKEN });
  const bigFunnel = funnel.rows.find((row) => row.cohort_start_ms === week0)!;
  assert.equal(bigFunnel.suppressed, false);
  assert.equal(bigFunnel.streams_created, 2);
  const smallFunnel = funnel.rows.find((row) => row.cohort_start_ms === week1)!;
  assert.equal(smallFunnel.suppressed, true);
  assert.equal(smallFunnel.streams_created, null);
  assert.equal(smallFunnel.median_time_to_first_claim_ms, null);
  assert.equal(smallFunnel.completion_rate, null);
});

test("exact median over bigint values never loses precision", () => {
  assert.equal(exactMedianBigInt([]), null);
  assert.equal(exactMedianBigInt([9_007_199_254_740_993n]), "9007199254740993");
  assert.equal(exactMedianBigInt([9_007_199_254_740_995n, 9_007_199_254_740_993n]), "9007199254740994");
  assert.equal(exactMedianBigInt([9_007_199_254_740_994n, 9_007_199_254_740_993n]), "9007199254740993.5");
  assert.equal(exactMedianBigInt([3n, 1n, 2n]), "2");
  assert.equal(exactMedianBigInt([2n, 1n]), "1.5");
});

test("per-asset aggregates match hand-computed fixture totals per window", (t) => {
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  const tokenB = "CtokenB";
  // Stream 1 (TOKEN): created 1000, topped up 200, claimed 100, then
  // cancelled settling 300 to the recipient and refunding 600 — all inside
  // the first hourly bucket. Stream 2 (tokenB): created 500 in the first
  // bucket, claimed 50 in the second bucket (ledger 4000 is past the hour).
  store.ingest(created("agg-create-1", "1", 1000n));
  store.ingest(event("agg-topup-1", "stream_topped_up", 15, { sender: SENDER, amount: 200n, new_deposit: 1200n }));
  store.ingest(event("agg-withdraw-1", "withdrawn", 20, { recipient: RECIPIENT, amount: 100n, withdrawn_total: 100n }));
  store.ingest(event("agg-cancel-1", "stream_cancelled", 30, { cancelled_by: SENDER, recipient_amount: 300n, sender_amount: 600n }));
  store.ingest(event("agg-create-2", "stream_created", 40, {
    sender: SENDER,
    recipient: RECIPIENT,
    token: tokenB,
    deposit: 500n,
    start_time: BigInt(BASE_SEC),
    end_time: BigInt(BASE_SEC + 10000),
    cancelable: true,
  }, "2"));
  store.ingest(event("agg-withdraw-2", "withdrawn", 4000, { recipient: RECIPIENT, amount: 50n, withdrawn_total: 50n }, "2"));
  drain(store.analytics);

  const all = store.analytics.readAssetAggregates();
  assert.equal(all.length, 2, "assets are never combined into one row");
  const byToken = new Map(all.map((row) => [row.token, row]));
  assert.deepEqual(byToken.get(TOKEN), {
    token: TOKEN,
    streams_created: 1n,
    funded_volume: 1200n,
    claim_count: 1n,
    claimed_volume: 100n,
    cancellations: 1n,
    streams_active: 0n,
    settled_volume: 300n,
    refunded_volume: 600n,
  });
  assert.deepEqual(byToken.get(tokenB), {
    token: tokenB,
    streams_created: 1n,
    funded_volume: 500n,
    claim_count: 1n,
    claimed_volume: 50n,
    cancellations: 0n,
    streams_active: 1n,
    settled_volume: 0n,
    refunded_volume: 0n,
  });

  // Second bucket only: tokenB has a claim but no creation in the window,
  // and is counted rather than dropped; TOKEN has no activity at all.
  const secondHour = store.analytics.readAssetAggregates({ fromMs: BASE_MS + 3_600_000, toMs: BASE_MS + 7_200_000 });
  assert.deepEqual(secondHour, [{
    token: tokenB,
    streams_created: 0n,
    funded_volume: 0n,
    claim_count: 1n,
    claimed_volume: 50n,
    cancellations: 0n,
    streams_active: 1n,
    settled_volume: 0n,
    refunded_volume: 0n,
  }]);

  // Single-asset filter, unknown asset zeros, and empty window.
  assert.equal(store.analytics.readAssetAggregates({ token: TOKEN })[0]?.funded_volume, 1200n);
  const unknown = store.analytics.readAssetAggregates({ token: "Cunknown" });
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0]?.claimed_volume, 0n);
  assert.deepEqual(
    store.analytics.readAssetAggregates({ fromMs: BASE_MS + 86_400_000, toMs: BASE_MS + 90_000_000 }),
    [],
  );

  // Replay is idempotent through the fold: re-ingesting changes nothing.
  store.ingest(created("agg-create-1", "1", 1000n));
  drain(store.analytics);
  assert.equal(store.analytics.readAssetAggregates({ token: TOKEN })[0]?.funded_volume, 1200n);
});

test("per-asset aggregates HTTP surface validates the window and auth", async (t) => {
  const token = `C${"B".repeat(55)}`;
  const store = new StreamStore(":memory:");
  t.after(() => store.close());
  store.ingest(event("agg-http-create", "stream_created", 10, {
    sender: `G${"A".repeat(55)}`,
    recipient: `G${"C".repeat(55)}`,
    token,
    deposit: 1000n,
    start_time: BigInt(BASE_SEC),
    end_time: BigInt(BASE_SEC + 100),
  }));
  const metrics = new AnalyticsMetrics();
  const refresher = new AnalyticsRefresher(store.analytics, metrics);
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
    { refresher, metrics, apiToken: "analytics-test-token" }
  );
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const headers = { authorization: "Bearer analytics-test-token" };

  assert.equal((await fetch(`${base}/api/analytics/assets/aggregates`)).status, 401);
  assert.equal((await fetch(`${base}/api/analytics/assets/aggregates`, { headers })).status, 200);
  const refresh = await fetch(`${base}/api/analytics/refresh`, { method: "POST", headers });
  assert.equal(refresh.status, 200);

  const ok = await fetch(`${base}/api/analytics/assets/aggregates?token=${token}`, { headers });
  assert.equal(ok.status, 200);
  const body = await ok.json() as { data: { assets: Array<Record<string, unknown>> } };
  assert.equal(body.data.assets[0]?.["funded_volume"], "1000", "amounts serialize as integer strings");
  assert.equal(body.data.assets[0]?.["streams_created"], "1");

  const inverted = await fetch(`${base}/api/analytics/assets/aggregates?from_ms=2000&to_ms=1000`, { headers });
  assert.equal(inverted.status, 400);
  const tooLarge = await fetch(
    `${base}/api/analytics/assets/aggregates?from_ms=0&to_ms=${400 * 24 * 60 * 60 * 1000}`,
    { headers },
  );
  assert.equal(tooLarge.status, 400);
  // The cap applies to every request shape, not only both-bounds windows:
  // a lone from_ms resolves to_ms to now, so an ancient start is rejected.
  const loneFrom = await fetch(`${base}/api/analytics/assets/aggregates?from_ms=0`, { headers });
  assert.equal(loneFrom.status, 400);
  // A lone to_ms resolves from_ms to one maximum window before it and the
  // resolved bounds are echoed.
  const loneTo = await fetch(`${base}/api/analytics/assets/aggregates?to_ms=${BASE_MS}`, { headers });
  assert.equal(loneTo.status, 200);
  const loneToBody = await loneTo.json() as { data: { window: { from_ms: number; to_ms: number } } };
  assert.equal(loneToBody.data.window.to_ms, BASE_MS);
  assert.equal(loneToBody.data.window.from_ms, BASE_MS - 366 * 24 * 60 * 60 * 1000);
  const unknown = await fetch(`${base}/api/analytics/assets/aggregates?token=Cunknown`, { headers });
  assert.equal(unknown.status, 200);
  const unknownBody = await unknown.json() as { data: { assets: Array<Record<string, unknown>> } };
  assert.equal(unknownBody.data.assets[0]?.["funded_volume"], "0");
});
