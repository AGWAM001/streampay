import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { AnalyticsStream } from "../analytics";
import {
  addManualItem,
  checklistStorageKey,
  createPeriod,
  deletePeriod,
  derivePeriodAutoItems,
  listPeriods,
  MAX_ITEMS_PER_PERIOD,
  MAX_NOTE_LENGTH,
  MAX_PERIODS_PER_SCOPE,
  monthlyPeriodPreset,
  removeItem,
  setItemNote,
  setItemState,
  summarizePeriod,
  type StorageLike,
} from "./evidence-checklist";

function fakeStorage(): StorageLike & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    getItem: (key: string) => raw.get(key) ?? null,
    setItem: (key: string, value: string) => {
      raw.set(key, value);
    },
    removeItem: (key: string) => {
      raw.delete(key);
    },
  };
}

const WALLET_A = Keypair.random().publicKey();
const WALLET_B = Keypair.random().publicKey();
const TOKEN_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

function isoSec(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

describe("compliance evidence checklist store & derivation", () => {
  it("1. create period stores default items, auto and manual correctly typed", () => {
    const storage = fakeStorage();
    const res = createPeriod(
      { address: WALLET_A, network: "testnet" },
      { label: "2026-03 Payroll", start: "2026-03-01", end: "2026-03-31" },
      storage
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const periods = listPeriods({ address: WALLET_A, network: "testnet" }, storage);
    expect(periods).toHaveLength(1);
    expect(periods[0].label).toBe("2026-03 Payroll");
    expect(periods[0].start).toBe("2026-03-01");
    expect(periods[0].end).toBe("2026-03-31");

    const autoItems = periods[0].items.filter((it) => it.kind === "auto");
    const manualItems = periods[0].items.filter((it) => it.kind === "manual");
    expect(autoItems.map((it) => it.autoKey)).toEqual([
      "streams-created",
      "claims-reconciled",
      "failed-payments",
      "tax-lot-export",
    ]);
    expect(manualItems).toHaveLength(1);
    expect(manualItems[0].label).toBe("Exceptions noted");
    expect(manualItems[0].state).toBe("pending");
  });

  it("2. monthly preset produces correct start and end including 28-day Feb and leap year", () => {
    expect(monthlyPeriodPreset(2025, 2)).toEqual({
      label: "2025-02",
      start: "2025-02-01",
      end: "2025-02-28",
    });
    expect(monthlyPeriodPreset(2024, 2)).toEqual({
      label: "2024-02",
      start: "2024-02-01",
      end: "2024-02-29",
    });
    expect(monthlyPeriodPreset(2026, 4)).toEqual({
      label: "2026-04",
      start: "2026-04-01",
      end: "2026-04-30",
    });
    expect(monthlyPeriodPreset(2026, 12)).toEqual({
      label: "2026-12",
      start: "2026-12-01",
      end: "2026-12-31",
    });
  });

  it("3. state, note, add, and remove on manual items persist and reload", () => {
    const storage = fakeStorage();
    const scope = { address: WALLET_A, network: "testnet" as const };
    const created = createPeriod(
      scope,
      { label: "2026-05", start: "2026-05-01", end: "2026-05-31" },
      storage
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const added = addManualItem(scope, created.value.id, "Treasury sign-off archived", storage);
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const addedItem = added.value.items.find((it) => it.label === "Treasury sign-off archived");
    expect(addedItem?.kind).toBe("manual");
    expect(addedItem).toBeDefined();
    if (!addedItem) return;

    const marked = setItemState(scope, created.value.id, addedItem.id, "done", storage);
    expect(marked.ok).toBe(true);

    const noted = setItemNote(
      scope,
      created.value.id,
      addedItem.id,
      "Archived in internal ledger ref #44",
      storage
    );
    expect(noted.ok).toBe(true);

    // Reload from storage and verify persistence
    const reloaded = listPeriods(scope, storage)[0];
    const reloadedItem = reloaded.items.find((it) => it.id === addedItem.id);
    expect(reloadedItem?.state).toBe("done");
    expect(reloadedItem?.note).toBe("Archived in internal ledger ref #44");

    // Removing manual item succeeds and persists
    const removed = removeItem(scope, created.value.id, addedItem.id, storage);
    expect(removed.ok).toBe(true);
    expect(listPeriods(scope, storage)[0].items.some((it) => it.id === addedItem.id)).toBe(false);

    // Deleting the period removes it
    const deleted = deletePeriod(scope, created.value.id, storage);
    expect(deleted.ok).toBe(true);
    expect(listPeriods(scope, storage)).toHaveLength(0);
  });

  it("4. auto items cannot be set to done or removed by the user, but notes are editable", () => {
    const storage = fakeStorage();
    const scope = { address: WALLET_A, network: "testnet" as const };
    const created = createPeriod(
      scope,
      { label: "2026-06", start: "2026-06-01", end: "2026-06-30" },
      storage
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const autoItem = created.value.items.find((it) => it.kind === "auto")!;
    const checkAttempt = setItemState(scope, created.value.id, autoItem.id, "done", storage);
    expect(checkAttempt.ok).toBe(false);
    if (!checkAttempt.ok) {
      expect(checkAttempt.code).toBe("AUTO_ITEM_NOT_CHECKABLE");
    }

    const removeAttempt = removeItem(scope, created.value.id, autoItem.id, storage);
    expect(removeAttempt.ok).toBe(false);
    if (!removeAttempt.ok) {
      expect(removeAttempt.code).toBe("AUTO_ITEM_NOT_REMOVABLE");
    }

    // Notes on auto items remain user-editable
    const noteAttempt = setItemNote(
      scope,
      created.value.id,
      autoItem.id,
      "Confirmed count matches payroll sheet",
      storage
    );
    expect(noteAttempt.ok).toBe(true);
    const reloadedAuto = listPeriods(scope, storage)[0].items.find((it) => it.id === autoItem.id);
    expect(reloadedAuto?.state).toBe("pending");
    expect(reloadedAuto?.note).toBe("Confirmed count matches payroll sheet");
  });

  it("5. data is isolated per wallet and per network", () => {
    const storage = fakeStorage();
    const scopeATest = { address: WALLET_A, network: "testnet" as const };
    const scopeAPub = { address: WALLET_A, network: "public" as const };
    const scopeBTest = { address: WALLET_B, network: "testnet" as const };

    createPeriod(scopeATest, { label: "A-testnet", start: "2026-01-01", end: "2026-01-31" }, storage);
    createPeriod(scopeAPub, { label: "A-public", start: "2026-02-01", end: "2026-02-28" }, storage);
    createPeriod(scopeBTest, { label: "B-testnet", start: "2026-03-01", end: "2026-03-31" }, storage);

    expect(listPeriods(scopeATest, storage).map((p) => p.label)).toEqual(["A-testnet"]);
    expect(listPeriods(scopeAPub, storage).map((p) => p.label)).toEqual(["A-public"]);
    expect(listPeriods(scopeBTest, storage).map((p) => p.label)).toEqual(["B-testnet"]);

    expect(checklistStorageKey(WALLET_A, "testnet")).toBe(
      `streampay:testnet:${WALLET_A}:evidenceChecklist`
    );
    expect(checklistStorageKey(WALLET_A, "public")).toBe(
      `streampay:public:${WALLET_A}:evidenceChecklist`
    );
  });

  it("6. overlapping periods are allowed and tracked independently", () => {
    const storage = fakeStorage();
    const scope = { address: WALLET_A, network: "testnet" as const };

    const p1 = createPeriod(
      scope,
      { label: "H1 March", start: "2026-03-01", end: "2026-03-15" },
      storage
    );
    const p2 = createPeriod(
      scope,
      { label: "Full March", start: "2026-03-01", end: "2026-03-31" },
      storage
    );
    expect(p1.ok && p2.ok).toBe(true);
    if (!p1.ok || !p2.ok) return;

    const p1Manual = p1.value.items.find((it) => it.kind === "manual")!;
    setItemState(scope, p1.value.id, p1Manual.id, "done", storage);

    const periods = listPeriods(scope, storage);
    const reloaded1 = periods.find((p) => p.id === p1.value.id)!;
    const reloaded2 = periods.find((p) => p.id === p2.value.id)!;

    expect(reloaded1.items.find((it) => it.kind === "manual")?.state).toBe("done");
    expect(reloaded2.items.find((it) => it.kind === "manual")?.state).toBe("pending");
  });

  it("7. caps return clear errors for note length, item count, and period count", () => {
    const storage = fakeStorage();
    const scope = { address: WALLET_A, network: "testnet" as const };

    const created = createPeriod(
      scope,
      { label: "Cap Test", start: "2026-07-01", end: "2026-07-31" },
      storage
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Note length cap
    const manualId = created.value.items.find((it) => it.kind === "manual")!.id;
    const tooLongNote = "x".repeat(MAX_NOTE_LENGTH + 1);
    const noteRes = setItemNote(scope, created.value.id, manualId, tooLongNote, storage);
    expect(noteRes.ok).toBe(false);
    if (!noteRes.ok) {
      expect(noteRes.code).toBe("NOTE_TOO_LONG");
      expect(noteRes.error).toContain(String(MAX_NOTE_LENGTH));
    }

    // Item count cap
    const initialCount = created.value.items.length;
    for (let i = initialCount; i < MAX_ITEMS_PER_PERIOD; i++) {
      const addRes = addManualItem(scope, created.value.id, `Item ${i}`, storage);
      expect(addRes.ok).toBe(true);
    }
    const overflowItem = addManualItem(scope, created.value.id, "Overflow item", storage);
    expect(overflowItem.ok).toBe(false);
    if (!overflowItem.ok) {
      expect(overflowItem.code).toBe("ITEM_LIMIT_REACHED");
      expect(overflowItem.error).toContain(String(MAX_ITEMS_PER_PERIOD));
    }

    // Period count cap
    for (let i = 1; i < MAX_PERIODS_PER_SCOPE; i++) {
      const pRes = createPeriod(
        scope,
        { label: `Period ${i}`, start: "2026-07-01", end: "2026-07-31" },
        storage
      );
      expect(pRes.ok).toBe(true);
    }
    const overflowPeriod = createPeriod(
      scope,
      { label: "Overflow period", start: "2026-07-01", end: "2026-07-31" },
      storage
    );
    expect(overflowPeriod.ok).toBe(false);
    if (!overflowPeriod.ok) {
      expect(overflowPeriod.code).toBe("PERIOD_LIMIT_REACHED");
      expect(overflowPeriod.error).toContain(String(MAX_PERIODS_PER_SCOPE));
    }
  });

  it("8. corrupt or invalid stored JSON falls back safely without throwing", () => {
    const storage = fakeStorage();
    const scope = { address: WALLET_A, network: "testnet" as const };
    const key = checklistStorageKey(WALLET_A, "testnet");

    storage.setItem(key, "{not-valid-json");
    expect(listPeriods(scope, storage)).toEqual([]);

    storage.setItem(key, JSON.stringify({ version: 999, periods: "bad" }));
    expect(listPeriods(scope, storage)).toEqual([]);

    storage.setItem(key, JSON.stringify({ version: 1, periods: [{ id: 123 }] }));
    expect(listPeriods(scope, storage)).toEqual([]);
  });

  it("9. derivation handles zero activity, indexer failure, and real activity accurately", () => {
    const period = { start: "2026-03-01", end: "2026-03-31" };

    // Zero activity -> no-activity, never a false done
    const emptyDerived = derivePeriodAutoItems(period, {
      indexerAvailable: true,
      streams: [],
    });
    expect(emptyDerived["streams-created"].status).toBe("no-activity");
    expect(emptyDerived["claims-reconciled"].status).toBe("no-activity");
    expect(emptyDerived["failed-payments"].status).toBe("no-activity");
    expect(emptyDerived["tax-lot-export"].status).toBe("no-activity");

    // Indexer unavailable -> unknown on every auto item
    const downDerived = derivePeriodAutoItems(period, {
      indexerAvailable: false,
      streams: [],
    });
    expect(downDerived["streams-created"].status).toBe("unknown");
    expect(downDerived["claims-reconciled"].status).toBe("unknown");
    expect(downDerived["failed-payments"].status).toBe("unknown");
    expect(downDerived["tax-lot-export"].status).toBe("unknown");

    // Real activity: fully claimed active stream + a cancelled stream
    const fullyClaimed: AnalyticsStream = {
      id: "101",
      token: TOKEN_A,
      deposit: 1_000_000n,
      withdrawn: 1_000_000n,
      startTime: isoSec("2026-03-01T00:00:00Z"),
      endTime: isoSec("2026-03-31T00:00:00Z"),
      status: "Depleted",
    };
    const activeClean = derivePeriodAutoItems(period, {
      indexerAvailable: true,
      streams: [fullyClaimed],
    });
    expect(activeClean["streams-created"].status).toBe("done");
    expect(activeClean["claims-reconciled"].status).toBe("done");
    expect(activeClean["failed-payments"].status).toBe("done");
    // Tax-lot export has no persisted history source -> unknown when withdrawals exist
    expect(activeClean["tax-lot-export"].status).toBe("unknown");
    expect(activeClean["tax-lot-export"].linkHref).toBe("/#tax-lot-export-title");

    // Stream with unclaimed accrual and Cancelled status -> pending
    const cancelledStream: AnalyticsStream = {
      id: "102",
      token: TOKEN_A,
      deposit: 2_000_000n,
      withdrawn: 500_000n,
      startTime: isoSec("2026-03-05T00:00:00Z"),
      endTime: isoSec("2026-03-25T00:00:00Z"),
      status: "Cancelled",
    };
    const withException = derivePeriodAutoItems(period, {
      indexerAvailable: true,
      streams: [cancelledStream],
    });
    expect(withException["streams-created"].status).toBe("done");
    expect(withException["claims-reconciled"].status).toBe("pending");
    expect(withException["failed-payments"].status).toBe("pending");
    expect(withException["tax-lot-export"].status).toBe("unknown");
  });

  it("10. summary treats not-applicable as resolved and unknown / no-activity auto items as outstanding", () => {
    const storage = fakeStorage();
    const scope = { address: WALLET_A, network: "testnet" as const };
    const created = createPeriod(
      scope,
      { label: "2026-03", start: "2026-03-01", end: "2026-03-31" },
      storage
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Mark the default manual item as not-applicable
    const manualId = created.value.items.find((it) => it.kind === "manual")!.id;
    const updated = setItemState(scope, created.value.id, manualId, "not-applicable", storage);
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;

    // When indexer is down: 4 auto items are unknown (outstanding), 1 manual N/A is resolved -> 1 of 5
    const downDerived = derivePeriodAutoItems(updated.value, {
      indexerAvailable: false,
      streams: [],
    });
    const downSummary = summarizePeriod(updated.value, downDerived);
    expect(downSummary.total).toBe(5);
    expect(downSummary.completed).toBe(1);
    expect(downSummary.outstandingCount).toBe(4);
    expect(downSummary.outstandingItems.every((o) => o.status === "unknown")).toBe(true);

    // When zero activity: 4 auto items are no-activity (outstanding), 1 manual N/A is resolved -> 1 of 5
    const emptyDerived = derivePeriodAutoItems(updated.value, {
      indexerAvailable: true,
      streams: [],
    });
    const emptySummary = summarizePeriod(updated.value, emptyDerived);
    expect(emptySummary.total).toBe(5);
    expect(emptySummary.completed).toBe(1);
    expect(emptySummary.outstandingCount).toBe(4);
    expect(emptySummary.outstandingItems.every((o) => o.status === "no-activity")).toBe(true);

    // With clean real activity: 3 auto done + 1 manual N/A = 4 of 5; tax-lot-export (unknown) is outstanding
    const cleanStream: AnalyticsStream = {
      id: "201",
      token: TOKEN_A,
      deposit: 500_000n,
      withdrawn: 500_000n,
      startTime: isoSec("2026-03-02T00:00:00Z"),
      endTime: isoSec("2026-03-28T00:00:00Z"),
      status: "Depleted",
    };
    const activeDerived = derivePeriodAutoItems(updated.value, {
      indexerAvailable: true,
      streams: [cleanStream],
    });
    const activeSummary = summarizePeriod(updated.value, activeDerived);
    expect(activeSummary.total).toBe(5);
    expect(activeSummary.completed).toBe(4);
    expect(activeSummary.outstandingCount).toBe(1);
    expect(activeSummary.outstandingItems[0].item.autoKey).toBe("tax-lot-export");
  });
});
