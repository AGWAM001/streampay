import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ClaimThresholdEvaluator } from "./claim-threshold-evaluator.ts";
import { ClaimThresholdStore } from "./claim-thresholds.ts";
import type { NotificationDispatcher } from "./dispatcher.ts";
import type { StreamEvent } from "./types.ts";

describe("ClaimThresholdStore", () => {
  let directory: string;
  let statePath: string;
  let store: ClaimThresholdStore;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "streampay-claim-thresholds-"));
    statePath = join(directory, "rules.json");
    store = new ClaimThresholdStore(statePath);
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("persists rules and only rearms after the balance falls below threshold", () => {
    const rule = store.add(
      { address: "GTEST", asset: "CTEST", threshold: "100" },
      1_000,
    );

    assert.equal(store.observe(rule.id, 100n, 2_000).crossed, true);
    assert.equal(store.observe(rule.id, 150n, 3_000).crossed, false);

    const restarted = new ClaimThresholdStore(statePath);
    assert.equal(restarted.list()[0].armed, false);
    assert.equal(restarted.observe(rule.id, 99n, 4_000).crossed, false);
    assert.equal(restarted.observe(rule.id, 100n, 5_000).crossed, true);
    assert.equal(restarted.list()[0].crossings, 2);
  });

  it("alerts on its first evaluation when the balance already meets the threshold", async () => {
    store.add(
      { address: "GTEST", asset: "CTEST", threshold: "100" },
      1_000,
    );
    const events: StreamEvent[] = [];
    const dispatcher: Pick<NotificationDispatcher, "dispatchStreamEvent"> = {
      dispatchStreamEvent: async (event) => {
        events.push(event);
        return {
          dispatchedCount: 1,
          successCount: 1,
          failureCount: 0,
          deferredCount: 0,
          queuedCount: 0,
        };
      },
    };
    const evaluator = new ClaimThresholdEvaluator(
      store,
      dispatcher,
      async () => new Map([["CTEST", 125n]]),
      "https://streampay.example",
    );

    const result = await evaluator.evaluate(2_000);

    assert.deepEqual(result, { skipped: false, evaluatedRules: 1, alertsQueued: 1 });
    assert.equal(events[0].payload.claimThreshold?.threshold, "100");
    assert.equal(events[0].payload.claimThreshold?.claimable, "125");
    assert.equal(events[0].payload.claimThreshold?.claimUrl, "https://streampay.example/address/GTEST");
    assert.equal(store.list()[0].armed, false);
  });

  it("retries a crossing after dispatch throws", async () => {
    store.add(
      { address: "GTEST", asset: "CTEST", threshold: "100" },
      1_000,
    );
    let attempts = 0;
    const evaluator = new ClaimThresholdEvaluator(
      store,
      {
        dispatchStreamEvent: async () => {
          attempts++;
          if (attempts === 1) throw new Error("temporary delivery failure");
          return {
            dispatchedCount: 1,
            successCount: 1,
            failureCount: 0,
            queuedCount: 0,
          };
        },
      },
      async () => new Map([["CTEST", 125n]]),
    );

    await assert.rejects(evaluator.evaluate(2_000), /temporary delivery failure/);
    assert.equal(store.list()[0].armed, true);
    assert.equal((await evaluator.evaluate(3_000)).alertsQueued, 1);
    assert.equal(store.list()[0].armed, false);
    assert.equal(store.list()[0].crossings, 1);
  });

  it("keeps the threshold armed when there is no eligible notification destination", async () => {
    store.add({ address: "GTEST", asset: "CTEST", threshold: "100" }, 1_000);
    const evaluator = new ClaimThresholdEvaluator(
      store,
      {
        dispatchStreamEvent: async () => ({
          dispatchedCount: 0,
          successCount: 0,
          failureCount: 0,
          queuedCount: 0,
        }),
      },
      async () => new Map([["CTEST", 125n]]),
    );

    assert.equal((await evaluator.evaluate(2_000)).alertsQueued, 0);
    assert.equal(store.list()[0].armed, true);
    assert.equal(store.list()[0].crossings, 0);
  });
});
