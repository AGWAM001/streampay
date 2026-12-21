import type { TimelineEntry } from "./stream-timeline.ts";
import type { StreamView } from "./stream-types.ts";

export interface StreamHistoryFilters {
  type: string;
  from: string;
  to: string;
  streamId: string;
  counterparty: string;
  asset: string;
  direction: "all" | "sent" | "received" | "neither";
}

export const EMPTY_STREAM_HISTORY_FILTERS: StreamHistoryFilters = {
  type: "", from: "", to: "", streamId: "", counterparty: "", asset: "", direction: "all",
};

function counterpartyFor(stream: StreamView, walletAddress: string | null, fallback: string | null): string {
  if (walletAddress === stream.sender) return stream.recipient;
  if (walletAddress === stream.recipient) return stream.sender;
  return fallback ?? "";
}

export function filterStreamHistory(
  entries: readonly TimelineEntry[],
  stream: StreamView,
  filters: StreamHistoryFilters,
  walletAddress: string | null = null
): TimelineEntry[] {
  const from = filters.from ? Date.parse(filters.from + "T00:00:00.000Z") : null;
  const to = filters.to ? Date.parse(filters.to + "T23:59:59.999Z") : null;
  const counterparty = filters.counterparty.trim().toLowerCase();
  const asset = filters.asset.trim().toLowerCase();
  return entries.filter((entry) => {
    if (filters.streamId && filters.streamId !== stream.id) return false;
    if (filters.type && entry.rawType !== filters.type && entry.kind !== filters.type) return false;
    const timestamp = Number(entry.timestampSeconds) * 1000;
    if (from !== null && timestamp < from) return false;
    if (to !== null && timestamp > to) return false;
    if (counterparty && !counterpartyFor(stream, walletAddress, entry.actor).toLowerCase().includes(counterparty)) return false;
    if (asset && !stream.token.toLowerCase().includes(asset)) return false;
    const direction = walletAddress === stream.sender
      ? "sent"
      : walletAddress === stream.recipient
        ? "received"
        : "neither";
    if (filters.direction !== "all" && direction !== filters.direction) return false;
    return true;
  });
}

function tokenUnits(amount: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) {
    throw new RangeError("token decimals must be an integer between 0 and 30");
  }
  const negative = amount < 0n;
  const absolute = negative ? -amount : amount;
  if (decimals === 0) return (negative ? "-" : "") + absolute.toString();
  const scale = 10n ** BigInt(decimals);
  const whole = absolute / scale;
  const fraction = (absolute % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return (negative ? "-" : "") + whole.toString() + (fraction ? "." + fraction : "");
}

function safeCell(value: string): string {
  // Prefix formula-leading text before CSV quoting. This applies to every
  // textual field, including hashes and addresses supplied by the indexer.
  const safe = /^[\s]*[=+\-@]/.test(value) ? "'" + value : value;
  return '"' + safe.replace(/"/g, '""') + '"';
}

export function streamHistoryCsv(
  entries: readonly TimelineEntry[],
  stream: StreamView,
  decimals: number | null,
  incomplete: boolean,
  walletAddress: string | null = null
): string {
  const columns = [
    "timestamp_utc", "ledger", "transaction_hash", "stream_id", "type",
    "counterparty", "token_contract", "amount_token_units", "amount_smallest_units",
  ];
  // Fallback snapshots describe current contract state, not indexed transactions.
  const transactionEntries = entries.filter((entry) => entry.kind !== "snapshot");
  const rows = transactionEntries.map((entry) => [
    entry.ledgerClosedAt,
    entry.ledger > 0 ? String(entry.ledger) : "",
    entry.txHash ?? "",
    stream.id,
    entry.rawType,
    counterpartyFor(stream, walletAddress, entry.actor),
    stream.token,
    entry.amount === null || decimals === null ? "" : tokenUnits(entry.amount, decimals),
    entry.amount === null ? "" : entry.amount.toString(),
  ]);
  const lines = incomplete
    ? ["# WARNING: history may be incomplete; the indexer pagination did not reach a verified end."]
    : [];
  lines.push(columns.map(safeCell).join(","));
  for (const row of rows) lines.push(row.map(safeCell).join(","));
  return lines.join("\r\n") + "\r\n";
}
