import { describe, expect, it } from "vitest";
import { filterStreamHistory, streamHistoryCsv, EMPTY_STREAM_HISTORY_FILTERS } from "./stream-history-export";
import type { TimelineEntry } from "./stream-timeline";
import type { StreamView } from "./stream-types";

const stream: StreamView = {
  id: "42", sender: "G" + "A".repeat(55), recipient: "G" + "B".repeat(55),
  token: "CA" + "C".repeat(54), deposit: "900719925474099312345", withdrawn: "0",
  startTime: 0, endTime: 100, cancelable: true, status: "active",
};
const entry = (overrides: Partial<TimelineEntry> = {}): TimelineEntry => ({
  id: "event-1", kind: "withdrawn", rawType: "withdrawn", ledger: 7,
  ledgerClosedAt: "2026-12-20T12:00:00.000Z", timeKind: "ledger",
  timestampSeconds: 1797768000n, actor: stream.recipient,
  amount: 900719925474099312345n, txHash: "abc", totalsAfter: {
    deposit: 0n, withdrawn: 0n, accrued: 0n, claimable: 0n, refundable: 0n,
  }, segmentBefore: null, ...overrides,
});
describe("stream history filters and CSV", () => {
  it("composes date, type, stream, counterparty, asset and direction filters", () => {
    const rows = [entry(), entry({ id: "other", rawType: "paused", kind: "paused", actor: stream.sender })];
    const filtered = filterStreamHistory(rows, stream, {
      ...EMPTY_STREAM_HISTORY_FILTERS, type: "withdrawn", from: "2026-12-20",
      to: "2026-12-20", streamId: "42", counterparty: stream.sender.slice(0, 8),
      asset: stream.token.slice(0, 8), direction: "received",
    }, stream.recipient);
    expect(filtered.map((row) => row.id)).toEqual(["event-1"]);
  });
  it("exports exact integer amounts, escaped CSV text and formula-safe cells", () => {
    const row = entry({ actor: '=HYPERLINK("bad")', txHash: "+cmd|' /C calc'!A0" });
    const csv = streamHistoryCsv([row], stream, 7, true);
    expect(csv).toContain('"90071992547409.9312345","900719925474099312345"');
    expect(csv).toContain('"timestamp_utc"');
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain("'+cmd");
    expect(csv).toContain("# WARNING: history may be incomplete");
  });
  it("never exports a fallback snapshot as a transaction", () => {
    const snapshot = entry({
      id: "snapshot",
      kind: "snapshot",
      rawType: "snapshot",
      timeKind: "snapshot",
      txHash: null,
      ledger: 0,
    });
    const csv = streamHistoryCsv([entry(), snapshot], stream, 7, false);
    expect(csv).toContain('"abc"');
    expect(csv).not.toContain('"snapshot"');
    expect(csv.split("\\r\\n").filter(Boolean)).toHaveLength(2);
  });
  it("exports a valid header-only file for an empty result", () => {
    const csv = streamHistoryCsv([], stream, 7, false);
    expect(csv.split("\r\n")[0]).toContain("amount_smallest_units");
    expect(csv.split("\r\n").filter(Boolean)).toHaveLength(1);
  });
});
