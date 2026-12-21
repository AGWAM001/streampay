import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { accountStreamPeriod, type AccountingEvent } from "./period-accounting.ts";
import type { StreamView } from "../stream-types.ts";

const stream: StreamView = {
  id: "7", sender: "G...", recipient: "G...", token: "C...", deposit: "1000",
  withdrawn: "0", startTime: 1000, endTime: 1100, cancelable: true, status: "Active",
};
const at = (seconds: number) => new Date(seconds * 1000).toISOString();
const event = (name: string, seconds: number, data: Record<string, unknown>, seq: number): AccountingEvent => ({
  name, ledger: seq, seq, event_id: String(seq), ledger_closed_at: at(seconds), data,
});
const created = () => event("stream_created", 1000, {
  deposit: "1000", start_time: "1000", end_time: "1100",
}, 1);

describe("accountStreamPeriod", () => {
  it("uses the historical creation schedule for a bounded invoice period", () => {
    const result = accountStreamPeriod(stream, [created()], 1025, 1075);
    assert.equal(result.streamed, 500n);
    assert.equal(result.withdrawn, 0n);
  });

  it("freezes accrual during a pause", () => {
    const result = accountStreamPeriod(stream, [
      created(), event("stream_paused", 1040, { paused_at: "1040" }, 2),
    ], 1000, 1060);
    assert.equal(result.streamed, 400n);
  });

  it("resumes by shifting the stream window without losing accrued value", () => {
    const result = accountStreamPeriod(stream, [
      created(), event("stream_paused", 1040, { paused_at: "1040" }, 2),
      event("stream_resumed", 1060, { new_end_time: "1120" }, 3),
    ], 1040, 1080);
    assert.equal(result.streamed, 200n);
  });

  it("prices a top-up only from its event time forward", () => {
    const result = accountStreamPeriod(stream, [
      created(), event("stream_topped_up", 1050, { amount: "500", new_deposit: "1500" }, 2),
    ], 1050, 1075);
    assert.equal(result.streamed, 250n);
  });

  it("stops accrual at cancellation and includes recipient payout", () => {
    const result = accountStreamPeriod(stream, [
      created(), event("stream_cancelled", 1050, { recipient_amount: "500" }, 2),
    ], 1000, 1100);
    assert.equal(result.streamed, 500n);
    assert.equal(result.withdrawn, 500n);
    assert.equal(result.clampedEnd, 1050);
  });

  it("assigns withdrawals to their ledger-closed invoice period", () => {
    const result = accountStreamPeriod(stream, [
      created(), event("withdrawn", 1040, { amount: "100", withdrawn_total: "100" }, 2),
      event("withdrawn", 1060, { amount: "200", withdrawn_total: "300" }, 3),
    ], 1050, 1100);
    assert.equal(result.withdrawn, 200n);
  });

  it("rejects histories without the creation event", () => {
    assert.throws(() => accountStreamPeriod(stream, [
      event("withdrawn", 1050, { amount: "1" }, 2),
    ], 1000, 1100), /creation event/);
  });
});
