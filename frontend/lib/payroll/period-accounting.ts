import { streamedAt } from "../oracle.ts";
import type { StreamView } from "@/lib/stream-types";

export interface AccountingEvent {
  seq?: number;
  id?: string;
  event_id?: string;
  name?: string;
  eventType?: string;
  ledger: number;
  ledger_closed_at?: string;
  ledgerClosedAt?: string;
  payload?: Record<string, unknown>;
  data?: Record<string, unknown>;
}
export interface PeriodAccounting { streamed: bigint; withdrawn: bigint; clampedStart: number; clampedEnd: number }
type Segment = { start: bigint; end: bigint; allocation: bigint; basis: bigint };
const int = (v: unknown): bigint | null => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  return null;
};
const field = (d: Record<string, unknown>, ...keys: string[]) => {
  for (const key of keys) if (d[key] !== undefined) return d[key];
  return undefined;
};
function eventTime(e: AccountingEvent): bigint {
  const parsed = Date.parse(e.ledger_closed_at ?? e.ledgerClosedAt ?? "");
  if (!Number.isFinite(parsed)) throw new Error("Indexer event has no valid ledger timestamp");
  return BigInt(Math.floor(parsed / 1000));
}

/** Replays indexed lifecycle events; refuses incomplete or ambiguous histories. */
export function accountStreamPeriod(stream: StreamView, events: readonly AccountingEvent[], periodStart: number, periodEnd: number): PeriodAccounting {
  if (!Number.isSafeInteger(periodStart) || !Number.isSafeInteger(periodEnd) || periodEnd <= periodStart) throw new RangeError("Invoice period must be a valid, increasing UTC interval");
  if (!events.length) throw new Error("Complete indexed stream history is required for period reconciliation");
  const ordered = [...events].sort((a,b) => a.ledger - b.ledger || (a.seq ?? 0) - (b.seq ?? 0) || String(a.event_id ?? a.id ?? "").localeCompare(String(b.event_id ?? b.id ?? "")));
  const seen = new Set<string>();
  let deposit = 0n, start = BigInt(stream.startTime), end = BigInt(stream.endTime);
  let segments: Segment[] = [], pausedAt: bigint | null = null, created = false, withdrawn = 0n, terminalAt: bigint | null = null;
  const accruedAt = (timestamp: bigint): bigint => {
    const at = terminalAt !== null && timestamp > terminalAt ? terminalAt : timestamp;
    const now = pausedAt !== null && at > pausedAt ? pausedAt : at;
    if (!segments.length) {
      const duration = end - start;
      if (duration <= 0n || deposit <= 0n) return 0n;
      return streamedAt(deposit, duration, now <= start ? 0n : now >= end ? duration : now - start);
    }
    return segments.reduce((sum, s) => {
      const elapsed = now <= s.start ? 0n : now >= s.end ? s.end - s.start : now - s.start;
      return sum + streamedAt(s.allocation, s.basis > 0n ? s.basis : 1n, elapsed);
    }, 0n);
  };
  const begin = BigInt(Math.max(periodStart, stream.startTime));
  const finish = BigInt(periodEnd);
  if (finish <= begin) return { streamed: 0n, withdrawn: 0n, clampedStart: Number(begin), clampedEnd: Number(finish) };
  let accruedAtStart: bigint | null = null;
  for (const event of ordered) {
    const id = String(event.event_id ?? event.id ?? `${event.ledger}:${event.name ?? event.eventType}`);
    if (seen.has(id)) continue;
    seen.add(id);
    const at = eventTime(event), type = event.name ?? event.eventType ?? "", data = event.payload ?? event.data ?? {};
    if (created && accruedAtStart === null && at > begin) accruedAtStart = accruedAt(begin);
    if (type === "stream_created" || type === "template_instantiated") {
      if (created) throw new Error("Indexer history contains duplicate stream creation events");
      created = true;
      deposit = int(data.deposit) ?? deposit;
      start = int(field(data, "start_time", "startTime")) ?? start;
      end = int(field(data, "end_time", "endTime")) ?? end;
    } else if (type === "stream_topped_up") {
      const amount = int(data.amount) ?? 0n, newDeposit = int(field(data, "new_deposit", "newDeposit"));
      const added = newDeposit !== null ? newDeposit - deposit : amount;
      if (added > 0n && end > at) {
        const prior = segments.length ? segments : [{ start, end, allocation: deposit, basis: end - start }];
        segments = prior.filter(s => s.start < at).map(s => ({ ...s, end: s.end < at ? s.end : at })).filter(s => s.end > s.start);
        segments.push({ start: at, end, allocation: added, basis: end - at });
      }
      deposit = newDeposit ?? deposit + added;
    } else if (type === "rate_change_accepted") {
      const effective = int(field(data, "effective_from", "effectiveFrom")) ?? at;
      const boundary = effective < start ? start : effective > end ? end : effective;
      const rate = int(field(data, "new_amount_per_second", "newAmountPerSecond"));
      const reserved = int(field(data, "reserved_at_new_rate", "reservedAtNewRate"));
      const owed = int(field(data, "owed_at_change", "owedAtChange"));
      const newDeposit = int(data.deposit);
      const tailAllocation = reserved ?? (rate !== null ? rate * (end - boundary) : newDeposit !== null && owed !== null ? newDeposit - owed : null);
      if (tailAllocation === null) throw new Error("Rate-change event is missing its reserved allocation");
      const prior = segments.length ? segments : [{ start, end, allocation: deposit, basis: end - start }];
      segments = prior.filter(s => s.start < boundary).map(s => ({ ...s, end: s.end < boundary ? s.end : boundary })).filter(s => s.end > s.start);
      if (end > boundary) segments.push({ start: boundary, end, allocation: tailAllocation, basis: end - boundary });
      deposit = newDeposit ?? (owed !== null ? owed + tailAllocation : deposit);
    } else if (type === "stream_paused") {
      pausedAt = int(field(data, "paused_at", "pausedAt")) ?? at;
    } else if (type === "stream_resumed") {
      const newEnd = int(field(data, "new_end_time", "newEndTime"));
      let shift = 0n;
      if (newEnd !== null && newEnd > end) shift = newEnd - end;
      else if (pausedAt !== null && pausedAt < end) { const from = pausedAt > start ? pausedAt : start; if (at > from) shift = at - from; }
      if (shift > 0n) { start += shift; end += shift; segments = segments.map(s => ({ ...s, start: s.start + shift, end: s.end + shift })); }
      if (newEnd !== null) end = newEnd;
      pausedAt = null;
    }
    if (type === "stream_cancelled") terminalAt = at;
    if (at >= begin && at < finish) {
      if (type === "withdrawn" || type === "sponsor_claim") withdrawn += int(data.amount) ?? 0n;
      else if (type === "batch_withdraw_summary" && Array.isArray(data.settled)) {
        for (const item of data.settled) if (item && typeof item === "object") {
          const row = item as Record<string, unknown>;
          if (String(row.stream_id ?? row.streamId) === stream.id) withdrawn += int(row.amount) ?? 0n;
        }
      } else if (type === "stream_cancelled") withdrawn += int(field(data, "recipient_amount", "recipientAmount")) ?? 0n;
    }
    if (created && accruedAtStart === null && at >= begin) accruedAtStart = accruedAt(begin);
  }
  if (!created) throw new Error("Indexer history is missing the stream creation event");
  if (accruedAtStart === null) accruedAtStart = accruedAt(begin);
  const stop = terminalAt !== null && terminalAt < finish ? terminalAt : finish;
  const streamed = accruedAt(stop) - accruedAtStart;
  if (streamed < 0n) throw new Error("Replayed accrual schedule is inconsistent");
  return { streamed, withdrawn, clampedStart: Number(begin), clampedEnd: Number(stop) };
}
