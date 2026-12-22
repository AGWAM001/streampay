import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";

import { StreamStore } from "../store.js";
import { createApp } from "../index.js";
import type { DecodedEvent } from "../types.js";
import { OutboxDispatcher } from "./dispatcher.js";
import { OutboxMetrics } from "./metrics.js";
import {
  DlqConfirmRequiredError,
  classifyDeadReason,
  getDlqEntry,
  listDlq,
  purgeDlq,
  replayDlqEntry,
} from "./dlq.js";
import {
  DlqRateLimitError,
  FixedWindowRateLimiter,
  replayDeadLetters,
} from "./replay.js";
import type { OutboxTransport, TransportResult } from "./transport.js";

const SECRET = "S" + "A".repeat(55);

function decodedEvent(id: string, ledger: number, data: Record<string, unknown> = {}): DecodedEvent {
  return {
    id,
    pagingToken: `cursor-${ledger}-${id}`,
    ledger,
    ledgerClosedAt: "2026-01-01T00:00:00.000Z",
    contractId: "C" + "X".repeat(54),
    name: "withdrawn",
    streamId: "1",
    data: { amount: "1000", ...data },
  };
}

function switchableTransport(error = "downstream outage") {
  const state = { up: false, delivered: [] as string[], attempts: 0 };
  const transport: OutboxTransport = async (intent): Promise<TransportResult> => {
    state.attempts++;
    if (!state.up) return { ok: false, status: 503, error };
    state.delivered.push(intent.idempotency_key);
    return { ok: true, status: 200 };
  };
  return { state, transport };
}

/** Two consumers; push-a dead-letters ev-1/ev-2, push-b dead-letters both too. */
async function setup(error?: string) {
  const store = new StreamStore(":memory:");
  store.outbox.createConsumer({
    id: "push-a", kind: "push", url: "https://hooks.example.invalid/a?token=abc123",
    secret: "consumer-signing-secret", max_attempts: 1,
  });
  store.outbox.createConsumer({
    id: "push-b", kind: "push", url: "https://hooks.example.invalid/b", max_attempts: 2,
  });
  const sw = switchableTransport(error);
  const dispatcher = new OutboxDispatcher(store.outbox, sw.transport, new OutboxMetrics(), {
    randomFn: () => 0,
  });
  store.ingest(decodedEvent("ev-1", 10, { api_key: "payload-secret", sender: "G" + "A".repeat(55) }));
  store.ingest(decodedEvent("ev-2", 11));
  await dispatcher.drainAll();
  // push-b needs a second attempt; make retries due and drain again.
  store.db.prepare("UPDATE outbox_intents SET next_retry_at = 0 WHERE state = 'pending'").run();
  await dispatcher.drainAll();
  return { store, dispatcher, ...sw };
}

async function withServer(
  store: StreamStore,
  dispatcher: OutboxDispatcher,
  fn: (base: string) => Promise<void>
): Promise<void> {
  const app = createApp(store, undefined, dispatcher, new OutboxMetrics());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function httpJson(url: string, init?: { method?: string; body?: unknown }) {
  const res = await fetch(url, {
    method: init?.method ?? "GET",
    headers: init?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data: data as Record<string, any>, text };
}

describe("outbox DLQ inspector", () => {
  it("lists entries with reason, age, attempts, counts by reason and oldest age", async () => {
    const { store } = await setup();
    try {
      const nowMs = Date.now() + 60_000;
      const result = listDlq(store.outbox, { nowMs });
      assert.equal(result.depth, 4);
      assert.equal(result.total, 4);
      assert.deepEqual(result.counts_by_reason, { max_attempts: 4 });
      assert.ok(result.oldest_age_ms >= 60_000);
      const entry = result.entries[0];
      assert.equal(entry.reason, "max_attempts");
      assert.equal(entry.reason_class, "max_attempts");
      assert.ok(entry.age_ms >= 60_000);
      assert.equal(entry.dead_cycles, 1);
      assert.ok(entry.dead_at);
      assert.equal(entry.last_error, "downstream outage");

      // Filters: consumer, reason, attempts, age.
      assert.equal(listDlq(store.outbox, { consumerId: "push-a" }).total, 2);
      assert.equal(listDlq(store.outbox, { reason: "reorg_retracted" }).total, 0);
      assert.equal(listDlq(store.outbox, { minAttempts: 2 }).total, 2, "only push-b took 2 attempts");
      assert.equal(listDlq(store.outbox, { maxAttempts: 1 }).total, 2);
      assert.equal(listDlq(store.outbox, { minAgeMs: 30_000, nowMs }).total, 4);
      assert.equal(listDlq(store.outbox, { maxAgeMs: 30_000, nowMs }).total, 0);
      const page = listDlq(store.outbox, { limit: 2, offset: 2 });
      assert.equal(page.entries.length, 2);
      assert.equal(page.total, 4, "total is exact, not page-sized");
    } finally {
      store.close();
    }
  });

  it("detail carries attempt history and never leaks payloads, secrets or headers", async () => {
    const { store } = await setup(`boom secret=hunter2 Bearer abc.def ${SECRET}`);
    try {
      const [first] = listDlq(store.outbox, { consumerId: "push-a" }).entries;
      const detail = getDlqEntry(store.outbox, first.intent_id)!;
      assert.equal(detail.attempt_history.length, 1);
      assert.equal(detail.attempt_history[0].outcome, "dead");
      const serialized = JSON.stringify(detail);
      for (const leak of ["hunter2", "abc.def", SECRET, "payload-secret", "consumer-signing-secret", "abc123"]) {
        assert.ok(!serialized.includes(leak), `detail must not leak ${leak}`);
      }
      assert.equal((detail.payload as Record<string, unknown>).api_key, "[REDACTED]");
      assert.equal(detail.consumer?.url, "https://hooks.example.invalid/***");
      assert.equal(getDlqEntry(store.outbox, 999_999), undefined);
    } finally {
      store.close();
    }
  });

  it("empty DLQ returns clean empty responses and batch ops are no-ops", async () => {
    const store = new StreamStore(":memory:");
    try {
      assert.deepEqual(listDlq(store.outbox), {
        entries: [], total: 0, depth: 0, counts_by_reason: {}, oldest_age_ms: 0,
      });
      const summary = await replayDeadLetters(store.outbox, {});
      assert.equal(summary.selected, 0);
      assert.equal(summary.held, 0);
      const purged = purgeDlq(store.outbox, {}, { confirm: true, actor: "test" });
      assert.equal(purged.purged, 0);
      assert.equal(purged.depth, 0);
    } finally {
      store.close();
    }
  });

  it("classifies failure reasons", () => {
    assert.equal(classifyDeadReason("max_attempts", null), "max_attempts");
    assert.equal(classifyDeadReason(null, "request timeout"), "timeout");
    assert.equal(classifyDeadReason(null, "HTTP 503"), "http_5xx");
    assert.equal(classifyDeadReason(null, "HTTP 404"), "http_4xx");
    assert.equal(classifyDeadReason(null, "ECONNREFUSED"), "network");
    assert.equal(classifyDeadReason(null, null), "unknown");
  });
});

describe("outbox DLQ controls", () => {
  it("batch dry-run reports the exact count; execute replays only the filtered set, capped", async () => {
    const { store, dispatcher, state } = await setup();
    try {
      state.up = true;
      const dry = await replayDeadLetters(store.outbox, { filter: { consumerId: "push-a" } });
      assert.equal(dry.mode, "dry-run");
      assert.equal(dry.selected, 2);
      assert.equal(state.delivered.length, 0);

      const capped = await replayDeadLetters(store.outbox, {
        execute: true, dispatcher, filter: { consumerId: "push-a", limit: 1 }, actor: "op-1",
      });
      assert.equal(capped.replayed, 1, "batch cap honoured");
      assert.equal(capped.delivered, 1);
      assert.equal(listDlq(store.outbox).depth, 3);

      const audit = store.outbox.dlqAuditLog();
      assert.equal(audit[0].action, "replay_batch");
      assert.equal(audit[0].actor, "op-1");
    } finally {
      store.close();
    }
  });

  it("paused consumer entries are held in dry-run and execute, then replay after re-enable", async () => {
    const { store, dispatcher, state } = await setup();
    try {
      state.up = true;
      store.outbox.setConsumerStatus("push-a", "disabled");
      const dry = await replayDeadLetters(store.outbox, {});
      assert.equal(dry.selected, 2, "only push-b would replay");
      assert.equal(dry.held, 2);
      const exec = await replayDeadLetters(store.outbox, { execute: true, dispatcher, actor: "op" });
      assert.equal(exec.delivered, 2);
      assert.equal(exec.held, 2);
      assert.equal(listDlq(store.outbox, { consumerId: "push-a" }).total, 2, "held entries stay dead");

      const [heldEntry] = listDlq(store.outbox, { consumerId: "push-a" }).entries;
      assert.equal(replayDlqEntry(store.outbox, heldEntry.intent_id, { actor: "op" }).status, "held");

      store.outbox.setConsumerStatus("push-a", "active");
      const retry = await replayDeadLetters(store.outbox, { execute: true, dispatcher, actor: "op" });
      assert.equal(retry.delivered, 2);
      assert.equal(listDlq(store.outbox).depth, 0);
    } finally {
      store.close();
    }
  });

  it("purge requires explicit confirm, is audit-logged, and updates counts", async () => {
    const { store } = await setup();
    try {
      assert.throws(
        () => purgeDlq(store.outbox, {}, { actor: "op" }),
        DlqConfirmRequiredError
      );
      assert.throws(
        () => purgeDlq(store.outbox, {}, { confirm: "yes", actor: "op" }),
        DlqConfirmRequiredError
      );
      assert.equal(listDlq(store.outbox).depth, 4, "unconfirmed purge deletes nothing");

      const result = purgeDlq(store.outbox, { consumerId: "push-a" }, { confirm: true, actor: "op-2" });
      assert.equal(result.purged, 2);
      assert.equal(result.matched, 2);
      assert.equal(result.depth, 2);
      assert.deepEqual(result.counts_by_reason, { max_attempts: 2 });
      const audit = store.outbox.dlqAuditLog();
      assert.equal(audit[0].action, "purge");
      assert.equal(audit[0].actor, "op-2");
      assert.deepEqual((audit[0].detail as { intent_ids: number[] }).intent_ids, result.intent_ids);
    } finally {
      store.close();
    }
  });

  it("entry that dead-letters again returns with an incremented cycle count", async () => {
    const { store, dispatcher } = await setup();
    try {
      const before = listDlq(store.outbox, { consumerId: "push-a" }).entries[0];
      assert.equal(before.dead_cycles, 1);
      const summary = await replayDeadLetters(store.outbox, {
        execute: true, dispatcher, filter: { consumerId: "push-a" }, actor: "op",
      });
      assert.equal(summary.dead, 2, "still down: dead again, not lost");
      const after = getDlqEntry(store.outbox, before.intent_id)!;
      assert.equal(after.dead_cycles, 2);
      assert.deepEqual(
        after.attempt_history.map((h) => h.outcome),
        ["dead", "replayed", "dead"]
      );
    } finally {
      store.close();
    }
  });

  it("concurrent replay of the same entry has a single winner", async () => {
    const { store, dispatcher, state } = await setup();
    try {
      state.up = true;
      const [target] = listDlq(store.outbox, { consumerId: "push-a" }).entries;
      const filter = { intentIds: [target.intent_id] };
      const [a, b] = await Promise.all([
        replayDeadLetters(store.outbox, { execute: true, dispatcher, filter, actor: "op-a" }),
        replayDeadLetters(store.outbox, { execute: true, dispatcher, filter, actor: "op-b" }),
      ]);
      assert.equal(a.replayed + b.replayed, 1, "exactly one reset wins");
      assert.equal(state.delivered.length, 1, "delivered exactly once");
      // Single-entry path: second caller sees a conflict, not a re-dispatch.
      const [entry] = listDlq(store.outbox, { consumerId: "push-a" }).entries;
      assert.equal(replayDlqEntry(store.outbox, entry.intent_id, { actor: "op-a" }).status, "replayed");
      assert.equal(replayDlqEntry(store.outbox, entry.intent_id, { actor: "op-b" }).status, "conflict");
    } finally {
      store.close();
    }
  });

  it("rate limiter caps executed controls and leaves dry-runs alone", async () => {
    const limiter = new FixedWindowRateLimiter(1, 60_000, () => 1_000);
    limiter.acquire();
    assert.throws(() => limiter.acquire(), DlqRateLimitError);

    const { store, dispatcher, state } = await setup();
    try {
      state.up = true;
      const tight = new FixedWindowRateLimiter(1, 60_000);
      await replayDeadLetters(store.outbox, { execute: true, dispatcher, actor: "op", rateLimiter: tight });
      await assert.rejects(
        replayDeadLetters(store.outbox, { execute: true, dispatcher, actor: "op", rateLimiter: tight }),
        DlqRateLimitError
      );
      const dry = await replayDeadLetters(store.outbox, { rateLimiter: tight });
      assert.equal(dry.mode, "dry-run", "dry-run is not rate-limited");
    } finally {
      store.close();
    }
  });

  it("metrics expose DLQ depth and oldest age", async () => {
    const { store } = await setup();
    try {
      const stats = store.outbox.stats();
      assert.equal(stats.depth.dead, 4);
      assert.ok(stats.oldestDeadAgeMs >= 0);
      const rendered = new OutboxMetrics().render(stats);
      assert.match(rendered, /streampay_outbox_dlq_depth 4/);
      assert.match(rendered, /streampay_outbox_dlq_oldest_age_seconds /);
    } finally {
      store.close();
    }
  });
});

describe("outbox DLQ HTTP surface", () => {
  it("serves list/detail, confirm-required purge, batch replay and audit", async () => {
    const { store, dispatcher, state } = await setup(`boom secret=hunter2`);
    try {
      await withServer(store, dispatcher, async (base) => {
        const list = await httpJson(`${base}/api/outbox/dlq?consumer=push-a&min_attempts=1`);
        assert.equal(list.status, 200);
        assert.equal(list.data.total, 2);
        assert.equal(list.data.depth, 4);
        assert.deepEqual(list.data.counts_by_reason, { max_attempts: 4 });
        assert.ok(!list.text.includes("hunter2"), "list never leaks secrets");
        const id = list.data.entries[0].intent_id;

        const detail = await httpJson(`${base}/api/outbox/dlq/${id}`);
        assert.equal(detail.status, 200);
        assert.equal(detail.data.attempt_history.length, 1);
        assert.ok(!detail.text.includes("payload-secret"));

        const badFilter = await httpJson(`${base}/api/outbox/dlq?min_age_ms=-1`);
        assert.equal(badFilter.status, 400);

        // Purge without confirm is refused and deletes nothing.
        const unconfirmed = await httpJson(`${base}/api/outbox/dlq/purge`, {
          method: "POST", body: { consumer_id: "push-a" },
        });
        assert.equal(unconfirmed.status, 400);
        assert.equal(unconfirmed.data.code, "confirm_required");
        assert.equal(listDlq(store.outbox).depth, 4);

        // Batch dry-run first: exact count, nothing changes.
        state.up = true;
        const dry = await httpJson(`${base}/api/outbox/dlq/replay`, {
          method: "POST", body: { consumer_id: "push-a" },
        });
        assert.equal(dry.data.mode, "dry-run");
        assert.equal(dry.data.selected, 2);
        assert.equal(state.delivered.length, 0);

        const exec = await httpJson(`${base}/api/outbox/dlq/replay`, {
          method: "POST", body: { consumer_id: "push-a", execute: true },
        });
        assert.equal(exec.data.delivered, 2);
        assert.equal(listDlq(store.outbox).depth, 2);

        // Paused consumer: single replay is held with a documented refusal.
        store.outbox.setConsumerStatus("push-b", "disabled");
        const [heldEntry] = listDlq(store.outbox).entries;
        const held = await httpJson(`${base}/api/outbox/dlq/${heldEntry.intent_id}/replay`, {
          method: "POST", body: {},
        });
        assert.equal(held.status, 409);
        assert.equal(held.data.code, "consumer_paused");

        const purged = await httpJson(`${base}/api/outbox/dlq/purge`, {
          method: "POST", body: { confirm: true },
        });
        assert.equal(purged.data.purged, 2);
        assert.equal(purged.data.depth, 0);

        const audit = await httpJson(`${base}/api/outbox/dlq/audit`);
        const actions = audit.data.entries.map((e: { action: string }) => e.action);
        assert.ok(actions.includes("purge"));
        assert.ok(actions.includes("replay_batch"));
        assert.ok(actions.includes("replay_single_held"));

        const metrics = await fetch(`${base}/metrics`);
        const body = await metrics.text();
        assert.match(body, /streampay_outbox_dlq_depth 0/);
      });
    } finally {
      store.close();
    }
  });
});
