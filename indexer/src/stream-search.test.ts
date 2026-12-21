import assert from "node:assert/strict";
import test from "node:test";
import * as http from "node:http";

import { StreamStore } from "./store.js";
import { createApp } from "./index.js";

const senderA = `G${"A".repeat(55)}`;
const senderB = `G${"B".repeat(55)}`;
const recipientA = `G${"C".repeat(55)}`;
const recipientB = `G${"D".repeat(55)}`;
const assetA = `C${"A".repeat(55)}`;
const assetB = `C${"B".repeat(55)}`;

function insertStream(
  store: StreamStore,
  streamId: string,
  sender: string,
  recipient: string,
  token: string,
  status: string,
): void {
  store.db.prepare(
    `INSERT INTO streams
      (stream_id, sender, recipient, token, deposit, withdrawn, start_time, end_time,
       cancelable, status, last_ledger, updated_at)
     VALUES (?, ?, ?, ?, '100', '0', '1', '2', 1, ?, 1, '2026-01-01T00:00:00Z')`,
  ).run(streamId, sender, recipient, token, status);
}

test("stream search matches each filter and their composition", () => {
  const store = new StreamStore(":memory:");
  try {
    insertStream(store, "10", senderA, recipientA, assetA, "active");
    insertStream(store, "20", senderA, recipientB, assetB, "cancelled");
    insertStream(store, "30", senderB, recipientA, assetA, "paused");
    insertStream(store, "40", senderB, recipientB, assetB, "active");

    const ids = (filters: Parameters<StreamStore["searchStreams"]>[0]) =>
      store.searchStreams(filters, undefined, 100).streams.map((stream) => stream.streamId);
    assert.deepEqual(ids({ sender: senderA }), ["10", "20"]);
    assert.deepEqual(ids({ recipient: recipientA }), ["10", "30"]);
    assert.deepEqual(ids({ asset: assetA }), ["10", "30"]);
    assert.deepEqual(ids({ status: "cancelled" }), ["20"]);
    assert.deepEqual(
      ids({ sender: senderA, recipient: recipientB, asset: assetB, status: "cancelled" }),
      ["20"],
    );
    assert.deepEqual(ids({ sender: senderA, recipient: recipientA, status: "cancelled" }), []);
  } finally {
    store.close();
  }
});

test("keyset cursor includes inserts ahead of the boundary once and uses the search index", () => {
  const store = new StreamStore(":memory:");
  try {
    for (const id of ["10", "20", "30", "40", "50"]) {
      insertStream(store, id, senderA, recipientA, assetA, "active");
    }

    const seen: string[] = [];
    const first = store.searchStreams({ recipient: recipientA }, undefined, 2);
    seen.push(...first.streams.map((stream) => stream.streamId));
    assert.equal(first.nextCursor, "20");

    insertStream(store, "35", senderA, recipientA, assetA, "active");
    const second = store.searchStreams({ recipient: recipientA }, first.nextCursor ?? undefined, 2);
    seen.push(...second.streams.map((stream) => stream.streamId));
    const third = store.searchStreams({ recipient: recipientA }, second.nextCursor ?? undefined, 2);
    seen.push(...third.streams.map((stream) => stream.streamId));
    assert.deepEqual(seen, ["10", "20", "30", "35", "40", "50"]);
    assert.equal(third.nextCursor, null);
    assert.equal(new Set(seen).size, seen.length);

    const plan = store.db.prepare(
      "EXPLAIN QUERY PLAN SELECT * FROM streams WHERE token = ? AND status = ? ORDER BY stream_id ASC LIMIT ?",
    ).all(assetA, "active", 3) as Array<{ detail: string }>;
    assert.ok(plan.some((row) => row.detail.includes("idx_streams_token_status_id")), JSON.stringify(plan));
  } finally {
    store.close();
  }
});

test("search route validates filters, limits and cursors and returns empty-page shape", async () => {
  const store = new StreamStore(":memory:");
  const server = http.createServer(createApp(store));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api/streams/search`;
  try {
    for (const query of [
      "",
      "?status=unknown",
      "?sender=bad",
      "?recipient=bad",
      "?asset=+",
      "?status=active&limit=0",
      "?status=active&limit=101",
      "?status=active&cursor=not-a-cursor",
    ]) {
      const response = await fetch(`${baseUrl}${query}`);
      assert.equal(response.status, 400, query);
      assert.equal(typeof (await response.json()).error, "string");
    }

    const empty = await fetch(`${baseUrl}?asset=${encodeURIComponent(assetA)}`);
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { count: 0, streams: [], nextCursor: null });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
