import { describe, expect, it, vi } from "vitest";
import {
  appendBulkActionRecords,
  bulkActionStorageKey,
  executeBulkStatusAction,
  failedStreamIds,
  latestPausedReasons,
  loadBulkActionRecords,
  mergeRetryResults,
  planBulkStatusAction,
  recordsFromSummary,
  streamActionHistory,
  validateBulkReason,
  type BulkActionStorageLike,
  type BulkStreamInput,
} from "./bulk-action";

const OPERATOR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OTHER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

const streams: BulkStreamInput[] = [
  { id: "1", sender: OPERATOR, recipient: OTHER, token: "USDC", status: "Active", department: "Eng" },
  { id: "2", sender: OPERATOR, recipient: OTHER, token: "USDC", status: "Paused", pausedReason: "compliance-hold", department: "Eng" },
  { id: "3", sender: OPERATOR, recipient: OTHER, token: "XLM", status: "Paused", pausedReason: "leave", department: "Ops" },
  { id: "4", sender: OPERATOR, recipient: OTHER, token: "XLM", status: "Cancelled" },
  { id: "5", sender: OTHER, recipient: OTHER, token: "USDC", status: "Active" },
];

describe("planBulkStatusAction", () => {
  it("plans mixed states: execute, no-op, blocked, unauthorized, missing", () => {
    const plan = planBulkStatusAction({
      streams,
      selectedIds: ["1", "2", "3", "4", "5", "99"],
      action: "pause",
      reasonCode: "funding",
      note: "Q4 gap",
      operator: OPERATOR,
    });
    const byId = Object.fromEntries(plan.items.map((i) => [i.streamId, i]));
    expect(byId["1"].transition).toBe("execute");
    expect(byId["1"].description).toBe("Active → Paused");
    expect(byId["2"].transition).toBe("noop");
    expect(byId["2"].description).toContain("already Paused");
    expect(byId["3"].transition).toBe("noop");
    expect(byId["4"].transition).toBe("blocked");
    expect(byId["4"].error).toContain("Cancelled");
    expect(byId["5"].transition).toBe("blocked");
    expect(byId["5"].error).toContain("Not authorized");
    expect(byId["99"].transition).toBe("blocked");
    expect(plan.executableIds).toEqual(["1"]);
    expect(plan.noopIds).toEqual(["2", "3"]);
    expect(plan.blocked).toHaveLength(3);
    expect(plan.canConfirm).toBe(true);
    expect(plan.reasonCode).toBe("funding");
    expect(plan.note).toBe("Q4 gap");
  });

  it("groups mixed assets and departments clearly", () => {
    const plan = planBulkStatusAction({
      streams,
      selectedIds: ["1", "2", "3"],
      action: "pause",
      reasonCode: "leave",
      operator: OPERATOR,
    });
    expect(plan.groupsByAsset).toEqual([
      { assetId: "USDC · Eng", streamIds: ["1", "2"] },
      { assetId: "XLM · Ops", streamIds: ["3"] },
    ]);
  });

  it("requires extra confirmation only when resuming a compliance-hold stream", () => {
    const resumeAll = planBulkStatusAction({
      streams,
      selectedIds: ["2", "3"],
      action: "resume",
      reasonCode: "leave",
      operator: OPERATOR,
    });
    expect(resumeAll.requiresComplianceConfirmation).toBe(true);
    expect(resumeAll.items.find((i) => i.streamId === "2")?.needsComplianceConfirmation).toBe(true);
    expect(resumeAll.items.find((i) => i.streamId === "3")?.needsComplianceConfirmation).toBe(false);

    const resumeNormal = planBulkStatusAction({
      streams,
      selectedIds: ["3"],
      action: "resume",
      reasonCode: "leave",
      operator: OPERATOR,
    });
    expect(resumeNormal.requiresComplianceConfirmation).toBe(false);
    expect(resumeNormal.executableIds).toEqual(["3"]);
  });

  it("validates reason codes: 'other' needs a note", () => {
    expect(validateBulkReason("other")).toContain("needs a short note");
    expect(validateBulkReason("other", "Reorg")).toBeNull();
    const plan = planBulkStatusAction({
      streams,
      selectedIds: ["1"],
      action: "pause",
      reasonCode: "other",
      operator: OPERATOR,
    });
    expect(plan.canConfirm).toBe(false);
    expect(plan.reasonError).toContain("needs a short note");
  });

  it("deduplicates repeated selected ids", () => {
    const plan = planBulkStatusAction({
      streams,
      selectedIds: ["1", "1", "1"],
      action: "pause",
      reasonCode: "leave",
      operator: OPERATOR,
    });
    expect(plan.items).toHaveLength(1);
  });
});

describe("executeBulkStatusAction", () => {
  it("reports per-stream outcomes and continues after a failure", async () => {
    const plan = planBulkStatusAction({
      streams,
      selectedIds: ["1", "2", "3", "5"],
      action: "pause",
      reasonCode: "funding",
      operator: OPERATOR,
    });
    const called: string[] = [];
    const executeFn = vi.fn(async (streamId: string) => {
      called.push(streamId);
      if (streamId === "1") throw new Error("Error(Contract, #99)");
    });
    const progress: number[] = [];
    const summary = await executeBulkStatusAction({
      plan,
      operator: OPERATOR,
      executeFn,
      onProgress: (done) => progress.push(done),
    });
    // No-op (#2, #3) and blocked (#5) are never sent; failed batch continues to #1 only.
    expect(called).toEqual(["1"]);
    expect(summary.succeeded).toEqual([]);
    expect(summary.noops).toEqual(["2", "3"]);
    expect(summary.failed).toEqual([
      { streamId: "1", error: "Error(Contract, #99)" },
      { streamId: "5", error: "Not authorized: connected wallet is not the stream sender." },
    ]);
    expect(progress).toEqual([1, 2, 3, 4]);
  });

  it("retries failures only and keeps prior successes without re-applying them", async () => {
    const streams2: BulkStreamInput[] = [
      { id: "1", sender: OPERATOR, recipient: OTHER, token: "USDC", status: "Active" },
      { id: "2", sender: OPERATOR, recipient: OTHER, token: "USDC", status: "Active" },
      { id: "3", sender: OPERATOR, recipient: OTHER, token: "USDC", status: "Paused" },
    ];
    const plan = planBulkStatusAction({
      streams: streams2,
      selectedIds: ["1", "2", "3"],
      action: "pause",
      reasonCode: "leave",
      operator: OPERATOR,
    });
    const firstCalls: string[] = [];
    const first = await executeBulkStatusAction({
      plan,
      operator: OPERATOR,
      executeFn: async (id) => {
        firstCalls.push(id);
        if (id === "2") throw new Error("temporary RPC failure");
      },
    });
    expect(firstCalls).toEqual(["1", "2"]);
    expect(first.succeeded).toEqual(["1"]);
    expect(first.noops).toEqual(["3"]);
    expect(first.failed.map((f) => f.streamId)).toEqual(["2"]);

    const retryCalls: string[] = [];
    const retried = await executeBulkStatusAction({
      plan,
      operator: OPERATOR,
      onlyStreamIds: failedStreamIds(first),
      executeFn: async (id) => {
        retryCalls.push(id);
      },
    });
    // Success #1 and no-op #3 are NOT re-applied; only #2 is retried.
    expect(retryCalls).toEqual(["2"]);
    expect(retried.succeeded).toEqual(["2"]);

    const merged = mergeRetryResults(first, retried);
    expect(merged.succeeded).toEqual(["1", "2"]);
    expect(merged.noops).toEqual(["3"]);
    expect(merged.failed).toEqual([]);
  });
});

describe("off-chain action records", () => {
  function memoryStorage(): BulkActionStorageLike {
    const map = new Map<string, string>();
    return {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => void map.set(key, value),
      removeItem: (key) => void map.delete(key),
    };
  }

  it("stores reason code + note per wallet and exposes stream history", async () => {
    const storage = memoryStorage();
    const plan = planBulkStatusAction({
      streams,
      selectedIds: ["1"],
      action: "pause",
      reasonCode: "role-change",
      note: "Moved to contractor",
      operator: OPERATOR,
    });
    const summary = await executeBulkStatusAction({
      plan,
      operator: OPERATOR,
      executeFn: async () => undefined,
    });
    const records = recordsFromSummary(summary, 1_800_000_000, OPERATOR);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      streamId: "1",
      action: "pause",
      reasonCode: "role-change",
      note: "Moved to contractor",
      outcome: "succeeded",
      storage: "off-chain-browser-local",
    });
    appendBulkActionRecords(storage, OPERATOR, records);
    expect(bulkActionStorageKey(OPERATOR)).toContain(OPERATOR);
    const loaded = loadBulkActionRecords(storage, OPERATOR);
    expect(loaded).toHaveLength(1);
    expect(streamActionHistory(loaded, "1")).toHaveLength(1);
    expect(streamActionHistory(loaded, "2")).toHaveLength(0);
    expect(latestPausedReasons(loaded)).toEqual({ "1": "role-change" });
    // Records are scoped per wallet.
    expect(loadBulkActionRecords(storage, OTHER)).toEqual([]);
  });

  it("tracks the latest successful pause reason for compliance-hold resume checks", () => {
    const records = [
      {
        id: "1", at: 10, actor: OPERATOR, streamId: "9", action: "pause" as const,
        targetStatus: "Paused" as const, reasonCode: "leave" as const,
        outcome: "succeeded" as const, storage: "off-chain-browser-local" as const,
      },
      {
        id: "2", at: 20, actor: OPERATOR, streamId: "9", action: "pause" as const,
        targetStatus: "Paused" as const, reasonCode: "compliance-hold" as const,
        outcome: "succeeded" as const, storage: "off-chain-browser-local" as const,
      },
      {
        id: "3", at: 30, actor: OPERATOR, streamId: "9", action: "pause" as const,
        targetStatus: "Paused" as const, reasonCode: "funding" as const,
        outcome: "failed" as const, storage: "off-chain-browser-local" as const,
      },
    ];
    expect(latestPausedReasons(records)).toEqual({ "9": "compliance-hold" });
  });
});
