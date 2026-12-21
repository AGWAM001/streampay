/**
 * Auditable historical accrual statements with a signed export bundle
 * (issue #829).
 *
 * A statement is computed from the transactional outbox journal — the same
 * event-ordered source the analytics fold reads — for one address and one
 * period. Every figure is traceable to the journal rows that produced it,
 * retracted/reorg rows are excluded with an explicit note, and the exported
 * bundle (statement JSON, CSV detail, manifest with SHA-256 per file) is
 * signed with the operator's Ed25519 key so a third party can verify it
 * offline against a pinned public key without trusting the indexer or UI.
 *
 * Accounting (matches analytics/fold.ts):
 * - `accrued` is cumulative accrual earned by the stream's recipient up to a
 *   wall-clock boundary. Pause/resume and rate-change schedules are replayed
 *   as piecewise segments and honoured at the exact boundary second, using the
 *   fold's own `accruedAt`.
 * - `claimed` is cumulative recipient withdrawals (`withdrawn`).
 * - `settled` is cumulative recipient payout on cancellation
 *   (`stream_cancelled.recipient_amount`).
 * - `refunded` is cumulative sender/refund-target return: cancellation
 *   remainder (`sender_amount`) plus negative rate-change adjustments.
 * - `remaining` = accrued - claimed - settled (earned but not yet paid).
 * Balances are stated as-of `from_ms` (opening, after events at or before the
 * boundary) and `to_ms` (closing); movements cover (from_ms, to_ms]. Opening
 * plus movements equals closing for every figure, asserted in code and again
 * by the offline verifier.
 *
 * Determinism: the journal sequence is the only clock for ordering, the
 * as-of tip is captured before reading, generation uses no wall-clock field,
 * ordering is stable (stream_id, token; event seq), and serialisation is
 * canonical JSON. The same journal and period therefore produce a
 * byte-identical bundle, including the deterministic Ed25519 signature.
 */
import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { canonicalJson } from "../audit/audit-export.js";
import { accruedAt, emptyDeltas, eventMs, foldEvent, type FoldContext } from "./fold.js";
import type { JournalEvent, JournalSource, RateSegment, RetractedJournalEvent, Role, StreamDim } from "./types.js";

export { canonicalJson };

export const STATEMENT_SCHEMA = "streampay.accrual-statement/v1";
export const STATEMENT_SCHEMA_VERSION = 1;
export const STATEMENT_MANIFEST_PREFIX = "STREAMPAY_STATEMENT_MANIFEST_V1\0";
export const STATEMENT_STREAM_FILE = "statement.json";
export const STATEMENT_DETAIL_FILE = "detail.csv";
export const STATEMENT_FILES = [STATEMENT_STREAM_FILE, STATEMENT_DETAIL_FILE] as const;

export type StatementErrorCode = "invalid_request" | "stream_not_authorised";

export class StatementError extends Error {
  constructor(
    readonly code: StatementErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "StatementError";
  }
}

export interface StatementBalances {
  accrued: string;
  claimed: string;
  settled: string;
  refunded: string;
  remaining: string;
}

export interface StatementEventEffects {
  claimed?: string;
  settled?: string;
  refunded?: string;
}

export interface StatementEventRef {
  seq: number;
  ledger: number;
  event_id: string;
  name: string;
  ledger_closed_at: string;
  /** True when the event falls inside the movement window (from_ms, to_ms]. */
  in_period: boolean;
  effects?: StatementEventEffects;
}

export interface StatementStreamRow {
  stream_id: string;
  token: string;
  roles: Role[];
  opening: StatementBalances;
  movement: StatementBalances;
  closing: StatementBalances;
  event_refs: StatementEventRef[];
}

export interface StatementTokenTotal {
  token: string;
  stream_count: number;
  opening: StatementBalances;
  movement: StatementBalances;
  closing: StatementBalances;
}

export interface StatementTotals {
  stream_count: number;
  token_count: number;
  opening: StatementBalances;
  movement: StatementBalances;
  closing: StatementBalances;
}

export interface AccrualStatement {
  schema: typeof STATEMENT_SCHEMA;
  schema_version: number;
  subject: { address: string };
  period: { from_ms: number; to_ms: number };
  filters: { token: string | null; stream_id: string | null };
  as_of: { seq: number; ledger: number; ledger_closed_at: string | null };
  streams: StatementStreamRow[];
  token_totals: StatementTokenTotal[];
  totals: StatementTotals;
  retractions: {
    excluded_count: number;
    events: RetractedJournalEvent[];
    note: string;
  };
}

export interface StatementManifestFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface StatementManifest {
  schema: typeof STATEMENT_SCHEMA;
  schema_version: number;
  subject: { address: string };
  period: { from_ms: number; to_ms: number };
  filters: { token: string | null; stream_id: string | null };
  as_of: { seq: number; ledger: number; ledger_closed_at: string | null };
  counts: {
    streams: number;
    tokens: number;
    events_referenced: number;
    retracted_events_excluded: number;
  };
  retraction_note: string;
  files: StatementManifestFile[];
  signer_public_key: string;
  /** Base64 Ed25519 signature over the domain-separated manifest digest. */
  signature: string;
}

export interface StatementBundle {
  manifest: StatementManifest;
  /** Exact file bytes as UTF-8 text, keyed by manifest file path. */
  files: Record<string, string>;
}

export interface ComputeStatementOptions {
  journal: JournalSource;
  address: string;
  fromMs: number;
  toMs: number;
  token?: string | null;
  streamId?: string | null;
  /** Journal rows read per batch; bounds memory on long periods. */
  batchSize?: number;
}

const ZERO_ACC = (): { accrued: bigint; claimed: bigint; settled: bigint; refunded: bigint; remaining: bigint } => ({
  accrued: 0n,
  claimed: 0n,
  settled: 0n,
  refunded: 0n,
  remaining: 0n,
});

function balanceStrings(row: { accrued: bigint; claimed: bigint; settled: bigint; refunded: bigint; remaining: bigint }): StatementBalances {
  return {
    accrued: row.accrued.toString(),
    claimed: row.claimed.toString(),
    settled: row.settled.toString(),
    refunded: row.refunded.toString(),
    remaining: row.remaining.toString(),
  };
}

function balanceBigints(row: StatementBalances): { accrued: bigint; claimed: bigint; settled: bigint; refunded: bigint; remaining: bigint } {
  return {
    accrued: BigInt(row.accrued),
    claimed: BigInt(row.claimed),
    settled: BigInt(row.settled),
    refunded: BigInt(row.refunded),
    remaining: BigInt(row.remaining),
  };
}

/** Assert opening + movement = closing for every figure, by name. */
export function assertBalancesReconcile(label: string, opening: StatementBalances, movement: StatementBalances, closing: StatementBalances): void {
  for (const key of ["accrued", "claimed", "settled", "refunded", "remaining"] as const) {
    const lhs = BigInt(opening[key]) + BigInt(movement[key]);
    const rhs = BigInt(closing[key]);
    if (lhs !== rhs) {
      throw new Error(
        `statement reconciliation failed for ${label}.${key}: opening ${opening[key]} + movement ${movement[key]} != closing ${closing[key]}`,
      );
    }
  }
  const expectedRemaining =
    BigInt(movement.accrued) - BigInt(movement.claimed) - BigInt(movement.settled);
  if (expectedRemaining !== BigInt(movement.remaining)) {
    throw new Error(
      `statement reconciliation failed for ${label}.remaining movement: accrued - claimed - settled ` +
        `(${expectedRemaining}) != remaining movement ${movement.remaining}`,
    );
  }
}

function text(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (typeof value === "number") return String(value);
  return null;
}

function num(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function roleOf(value: unknown): Role | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return null;
  const role = raw.toLowerCase();
  return role === "sender" || role === "recipient" ? role : null;
}

function cloneDim(dim: StreamDim): StreamDim {
  return {
    ...dim,
    segments: dim.segments.map((segment: RateSegment) => ({ ...segment })),
  };
}

/**
 * First pass: which streams involve the subject address at any point up to
 * the as-of tip? Streamed in journal batches so memory is bounded by the
 * stream ids that matter, never by the whole journal.
 */
function relevantStreamIds(
  journal: JournalSource,
  address: string,
  asOfSeq: number,
  batchSize: number,
): { ids: Set<string>; lastEvent: JournalEvent | null } {
  const ids = new Set<string>();
  let lastEvent: JournalEvent | null = null;
  let cursor = 0;
  for (;;) {
    const events = journal.journalAfterSeq(cursor, batchSize);
    if (events.length === 0) break;
    for (const event of events) {
      if (event.seq > asOfSeq) continue;
      lastEvent = event;
      const sid = event.stream_id ?? text(event.payload["stream_id"]);
      if (!sid) continue;
      const p = event.payload;
      let matches = false;
      switch (event.name) {
        case "stream_created":
          matches = text(p["sender"]) === address || text(p["recipient"]) === address;
          break;
        case "ownership_accepted":
          matches = text(p["new_owner"]) === address || text(p["previous_owner"]) === address;
          break;
        case "sender_transferred":
          matches = text(p["sender_from"]) === address || text(p["sender_to"]) === address;
          break;
        case "stream_refund_target_changed":
          matches = text(p["new_target"]) === address || text(p["previous_target"]) === address;
          break;
        case "withdrawn":
          matches = text(p["recipient"]) === address;
          break;
        default:
          break;
      }
      if (matches) ids.add(sid);
    }
    cursor = events[events.length - 1]!.seq;
    if (cursor >= asOfSeq || events.length < batchSize) break;
  }
  return { ids, lastEvent };
}

interface DimSnapshot {
  effectiveAt: number;
  seq: number;
  dim: StreamDim;
  /** While paused, accrual is frozen at this stream time. */
  capMs: number | null;
  /** Terminal states (cancelled/depleted) freeze cumulative accrual here. */
  overrideTotal: bigint | null;
}

interface MovementEntry {
  timeMs: number;
  seq: number;
  ledger: number;
  event_id: string;
  name: string;
  ledger_closed_at: string;
  claimed: bigint;
  settled: bigint;
  refunded: bigint;
}

interface Accumulator {
  stream_id: string;
  token: string;
  roles: Set<Role>;
  snapshots: DimSnapshot[];
  movements: MovementEntry[];
  refs: StatementEventRef[];
}

function noteRoles(roles: Set<Role>, address: string, event: JournalEvent, dim: StreamDim | undefined): void {
  const p = event.payload;
  switch (event.name) {
    case "stream_created":
      if (text(p["sender"]) === address) roles.add("sender");
      if (text(p["recipient"]) === address) roles.add("recipient");
      break;
    case "withdrawn":
      if (text(p["recipient"]) === address) roles.add("recipient");
      break;
    case "ownership_accepted": {
      const role = roleOf(p["role"]);
      if (role && (text(p["new_owner"]) === address || text(p["previous_owner"]) === address)) roles.add(role);
      break;
    }
    case "sender_transferred":
      if (text(p["sender_from"]) === address || text(p["sender_to"]) === address) roles.add("sender");
      if (p["refund_rights_transferred"] === true && text(p["sender_to"]) === address) roles.add("refund");
      if (p["refund_rights_transferred"] === false && text(p["sender_from"]) === address) roles.add("refund");
      break;
    case "stream_refund_target_changed":
      if (text(p["new_target"]) === address || text(p["previous_target"]) === address) roles.add("refund");
      break;
    default:
      break;
  }
  if (dim) {
    if (dim.sender === address) roles.add("sender");
    if (dim.recipient === address) roles.add("recipient");
    if (dim.refund_target === address) roles.add("refund");
  }
}

function roleOrder(role: Role): number {
  return role === "sender" ? 0 : role === "recipient" ? 1 : 2;
}

/**
 * Cumulative accrual at a wall-clock boundary `atMs`, honouring the exact
 * history of schedule edits (pause, resume, rate change, top-up, cancellation)
 * replayed from the analytics fold. Each snapshot carries the stream dimension
 * as the fold left it after that journal row; intervals accrue under the
 * previous dimension and each state change corrects the cumulative total at
 * its effective time (which also covers retroactive edits).
 */
function snapshotCumulative(snap: DimSnapshot, atMs: number): bigint {
  if (snap.overrideTotal !== null) return snap.overrideTotal;
  if (snap.capMs !== null && atMs > snap.capMs) return accruedAt(snap.dim, snap.capMs);
  return accruedAt(snap.dim, atMs);
}

function accruedAtBoundary(snapshots: DimSnapshot[], atMs: number): bigint {
  let accrued = 0n;
  let prevSnap: DimSnapshot | null = null;
  for (const snap of snapshots) {
    const eff = snap.effectiveAt;
    if (prevSnap !== null && eff > prevSnap.effectiveAt) {
      const to = Math.min(eff, atMs);
      if (to > prevSnap.effectiveAt) {
        accrued +=
          snapshotCumulative(prevSnap, to) - snapshotCumulative(prevSnap, prevSnap.effectiveAt);
      }
    }
    if (atMs < eff) return accrued;
    const newCum = snapshotCumulative(snap, eff);
    const oldCum = prevSnap !== null ? snapshotCumulative(prevSnap, eff) : 0n;
    accrued += newCum - oldCum;
    prevSnap = snap;
  }
  if (prevSnap !== null && atMs > prevSnap.effectiveAt) {
    accrued +=
      snapshotCumulative(prevSnap, atMs) - snapshotCumulative(prevSnap, prevSnap.effectiveAt);
  }
  return accrued;
}

function balancesForStream(
  acc: Accumulator,
  fromMs: number,
  toMs: number,
): { opening: StatementBalances; movement: StatementBalances; closing: StatementBalances } {
  const openingAccrued = accruedAtBoundary(acc.snapshots, fromMs);
  const closingAccrued = accruedAtBoundary(acc.snapshots, toMs);

  const openingFlows = { claimed: 0n, settled: 0n, refunded: 0n };
  const closingFlows = { claimed: 0n, settled: 0n, refunded: 0n };
  for (const entry of acc.movements) {
    if (entry.timeMs <= fromMs) {
      openingFlows.claimed += entry.claimed;
      openingFlows.settled += entry.settled;
      openingFlows.refunded += entry.refunded;
    }
    if (entry.timeMs <= toMs) {
      closingFlows.claimed += entry.claimed;
      closingFlows.settled += entry.settled;
      closingFlows.refunded += entry.refunded;
    }
  }
  const movementFlows = {
    claimed: closingFlows.claimed - openingFlows.claimed,
    settled: closingFlows.settled - openingFlows.settled,
    refunded: closingFlows.refunded - openingFlows.refunded,
  };

  const openingRaw = {
    accrued: openingAccrued,
    claimed: openingFlows.claimed,
    settled: openingFlows.settled,
    refunded: openingFlows.refunded,
    remaining: openingAccrued - openingFlows.claimed - openingFlows.settled,
  };
  const closingRaw = {
    accrued: closingAccrued,
    claimed: closingFlows.claimed,
    settled: closingFlows.settled,
    refunded: closingFlows.refunded,
    remaining: closingAccrued - closingFlows.claimed - closingFlows.settled,
  };
  const accruedMovement = closingAccrued - openingAccrued;
  const movementRaw = {
    accrued: accruedMovement,
    claimed: movementFlows.claimed,
    settled: movementFlows.settled,
    refunded: movementFlows.refunded,
    remaining: accruedMovement - movementFlows.claimed - movementFlows.settled,
  };

  const opening = balanceStrings(openingRaw);
  const movement = balanceStrings(movementRaw);
  const closing = balanceStrings(closingRaw);
  assertBalancesReconcile(`stream ${acc.stream_id}`, opening, movement, closing);
  return { opening, movement, closing };
}

function sortRefs(refs: StatementEventRef[]): StatementEventRef[] {
  return [...refs].sort((a, b) => a.seq - b.seq || (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0));
}

/**
 * Compute the statement for one address and period from the journal. The
 * journal is read in batches twice (relevance filter, then fold replay) and
 * the fold's aggregate maps are cleared after every row, so memory is bounded
 * by the streams in scope and one journal batch, not by period length.
 */
export function computeAccrualStatement(options: ComputeStatementOptions): AccrualStatement {
  const { journal, address, fromMs, toMs } = options;
  if (!/^[GCB][A-Z2-7]{55}$/.test(address)) {
    throw new StatementError("invalid_request", "invalid Stellar address");
  }
  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 || toMs < 0 || fromMs > toMs) {
    throw new StatementError("invalid_request", "from_ms and to_ms must be non-negative safe integers with from_ms <= to_ms");
  }
  const tokenFilter = options.token ?? null;
  const streamFilter = options.streamId ?? null;
  if (streamFilter !== null && !/^\d+$/.test(streamFilter)) {
    throw new StatementError("invalid_request", "stream_id must be an unsigned integer");
  }
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 1000));
  const tip = journal.journalTip();
  const asOfSeq = tip.seq;
  const asOfLedger = tip.ledger;

  const { ids: relevant, lastEvent } = relevantStreamIds(journal, address, asOfSeq, batchSize);
  if (streamFilter !== null && !relevant.has(streamFilter)) {
    throw new StatementError(
      "stream_not_authorised",
      `stream ${streamFilter} is not associated with address ${address} in this journal`,
    );
  }

  const accumulators = new Map<string, Accumulator>();
  const context: FoldContext = { bucketMs: 3_600_000, deltas: emptyDeltas() };
  let cursor = 0;
  for (;;) {
    const events = journal.journalAfterSeq(cursor, batchSize);
    if (events.length === 0) break;
    for (const rawEvent of events) {
      if (rawEvent.seq > asOfSeq) continue;
      const sid = rawEvent.stream_id ?? text(rawEvent.payload["stream_id"]);
      if (!sid || !relevant.has(sid)) continue;
      if (streamFilter !== null && sid !== streamFilter) continue;
      const event: JournalEvent = rawEvent.stream_id === null && sid ? { ...rawEvent, stream_id: sid } : rawEvent;
      foldEvent(context, event);
      const dim = context.deltas.dims.get(sid);
      if (dim !== undefined) {
        let acc = accumulators.get(sid);
        if (acc === undefined) {
          acc = { stream_id: sid, token: dim.token, roles: new Set(), snapshots: [], movements: [], refs: [] };
          accumulators.set(sid, acc);
        }
        noteRoles(acc.roles, address, event, dim);
        const observedMs = eventMs(event);
        const effectiveAt = event.name === "stream_created" ? Math.min(observedMs, dim.start_ms) : observedMs;
        let capMs: number | null = dim.status === "paused" ? dim.paused_at_ms : null;
        let overrideTotal: bigint | null = null;
        if (event.name === "withdrawn" && dim.status === "depleted") {
          overrideTotal = dim.claimed;
        } else if (event.name === "stream_cancelled" && dim.status === "cancelled") {
          const recipientAmount = num(event.payload["recipient_amount"]) ?? 0n;
          overrideTotal = dim.claimed + recipientAmount;
        }

        const inPeriod = observedMs > fromMs && observedMs <= toMs;
        const effects: StatementEventEffects = {};
        let claimed = 0n;
        let settled = 0n;
        let refunded = 0n;
        if (event.name === "withdrawn") {
          const amount = num(event.payload["amount"]);
          if (amount !== null && amount !== 0n) {
            claimed = amount;
            effects.claimed = amount.toString();
          }
        } else if (event.name === "stream_cancelled") {
          const recipientAmount = num(event.payload["recipient_amount"]);
          const senderAmount = num(event.payload["sender_amount"]);
          if (recipientAmount !== null && recipientAmount !== 0n) {
            settled = recipientAmount;
            effects.settled = recipientAmount.toString();
          }
          if (senderAmount !== null && senderAmount !== 0n) {
            refunded = senderAmount;
            effects.refunded = senderAmount.toString();
          }
        } else if (event.name === "rate_change_accepted") {
          const adjustment = num(event.payload["adjustment"]);
          if (adjustment !== null && adjustment < 0n) {
            refunded = -adjustment;
            effects.refunded = refunded.toString();
          }
        }
        acc.snapshots.push({ effectiveAt, seq: event.seq, dim: cloneDim(dim), capMs, overrideTotal });
        if (claimed !== 0n || settled !== 0n || refunded !== 0n) {
          acc.movements.push({
            timeMs: observedMs,
            seq: event.seq,
            ledger: event.ledger,
            event_id: event.event_id,
            name: event.name,
            ledger_closed_at: event.ledger_closed_at,
            claimed,
            settled,
            refunded,
          });
        }
        const ref: StatementEventRef = {
          seq: event.seq,
          ledger: event.ledger,
          event_id: event.event_id,
          name: event.name,
          ledger_closed_at: event.ledger_closed_at,
          in_period: inPeriod,
        };
        if (Object.keys(effects).length > 0) ref.effects = effects;
        acc.refs.push(ref);
      }
      // Keep memory bounded: the fold's aggregate deltas belong to the
      // materialized views, not the statement. Dimensions persist per stream.
      context.deltas.address.clear();
      context.deltas.asset.clear();
      context.deltas.bucket.clear();
      context.deltas.ladder.clear();
      context.deltas.rateEvents.clear();
      context.deltas.dimTouched.clear();
      context.deltas.dimClosed.clear();
    }
    cursor = events[events.length - 1]!.seq;
    if (cursor >= asOfSeq || events.length < batchSize) break;
  }

  const rows: StatementStreamRow[] = [];
  for (const acc of accumulators.values()) {
    if (tokenFilter !== null && acc.token !== tokenFilter) continue;
    acc.snapshots.sort((a, b) => a.effectiveAt - b.effectiveAt || a.seq - b.seq);
    const balances = balancesForStream(acc, fromMs, toMs);
    rows.push({
      stream_id: acc.stream_id,
      token: acc.token,
      roles: [...acc.roles].sort((a, b) => roleOrder(a) - roleOrder(b)),
      opening: balances.opening,
      movement: balances.movement,
      closing: balances.closing,
      event_refs: sortRefs(acc.refs),
    });
  }
  rows.sort((a, b) => (a.token < b.token ? -1 : a.token > b.token ? 1 : 0) || compareStreamId(a.stream_id, b.stream_id));

  const tokenTotalsMap = new Map<string, { stream_count: number; opening: ReturnType<typeof ZERO_ACC>; movement: ReturnType<typeof ZERO_ACC>; closing: ReturnType<typeof ZERO_ACC> }>();
  const grand = { stream_count: 0, opening: ZERO_ACC(), movement: ZERO_ACC(), closing: ZERO_ACC() };
  for (const row of rows) {
    const opening = balanceBigints(row.opening);
    const movement = balanceBigints(row.movement);
    const closing = balanceBigints(row.closing);
    let total = tokenTotalsMap.get(row.token);
    if (total === undefined) {
      total = { stream_count: 0, opening: ZERO_ACC(), movement: ZERO_ACC(), closing: ZERO_ACC() };
      tokenTotalsMap.set(row.token, total);
    }
    total.stream_count += 1;
    grand.stream_count += 1;
    for (const bucket of [total, grand]) {
      for (const key of ["accrued", "claimed", "settled", "refunded", "remaining"] as const) {
        bucket.opening[key] += opening[key];
        bucket.movement[key] += movement[key];
        bucket.closing[key] += closing[key];
      }
    }
  }
  const tokenTotals: StatementTokenTotal[] = [...tokenTotalsMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([token, total]) => {
      const opening = balanceStrings(total.opening);
      const movement = balanceStrings(total.movement);
      const closing = balanceStrings(total.closing);
      assertBalancesReconcile(`token ${token}`, opening, movement, closing);
      return { token, stream_count: total.stream_count, opening, movement, closing };
    });
  const grandOpening = balanceStrings(grand.opening);
  const grandMovement = balanceStrings(grand.movement);
  const grandClosing = balanceStrings(grand.closing);
  assertBalancesReconcile("totals", grandOpening, grandMovement, grandClosing);

  const retracted = journal.retractedEvents?.() ?? [];
  const retractionEvents = [...retracted].sort((a, b) => a.seq - b.seq);
  const retractionNote =
    retractionEvents.length === 0
      ? `No retracted or reorged journal rows were present (as of seq ${asOfSeq}); none were excluded.`
      : `${retractionEvents.length} retracted/reorg journal row(s) were excluded before computation ` +
        `(reorg retraction or redelivery); their seq/ledger/event ids are listed in retractions.events.`;

  return {
    schema: STATEMENT_SCHEMA,
    schema_version: STATEMENT_SCHEMA_VERSION,
    subject: { address },
    period: { from_ms: fromMs, to_ms: toMs },
    filters: { token: tokenFilter, stream_id: streamFilter },
    as_of: {
      seq: asOfSeq,
      ledger: asOfLedger,
      ledger_closed_at: lastEvent?.ledger_closed_at ?? null,
    },
    streams: rows,
    token_totals: tokenTotals,
    totals: {
      stream_count: grand.stream_count,
      token_count: tokenTotals.length,
      opening: grandOpening,
      movement: grandMovement,
      closing: grandClosing,
    },
    retractions: {
      excluded_count: retractionEvents.length,
      events: retractionEvents,
      note: retractionNote,
    },
  };
}

function compareStreamId(a: string, b: string): number {
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA && numericB) {
    const bigA = BigInt(a);
    const bigB = BigInt(b);
    return bigA < bigB ? -1 : bigA > bigB ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

// ── CSV detail ───────────────────────────────────────────────────────────────

export const STATEMENT_CSV_COLUMNS = [
  "stream_id", "token", "roles",
  "opening_accrued", "accrued_movement", "closing_accrued",
  "opening_claimed", "claimed_movement", "closing_claimed",
  "opening_settled", "settled_movement", "closing_settled",
  "opening_refunded", "refunded_movement", "closing_refunded",
  "opening_remaining", "remaining_movement", "closing_remaining",
  "event_refs",
] as const;

const CSV_FORMULA_START = /^[\s\u0000-\u001f]*[=+\-@]/;

function csvCell(value: string): string {
  const safe = CSV_FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function csvUnescape(value: string): string {
  return value.startsWith("'") && CSV_FORMULA_START.test(value.slice(1)) ? value.slice(1) : value;
}

export function statementToCsv(statement: AccrualStatement): string {
  const lines = [STATEMENT_CSV_COLUMNS.join(",")];
  for (const row of statement.streams) {
    const refs = row.event_refs
      .map((ref) => `${ref.seq}:${ref.ledger}:${ref.event_id}:${ref.name}:${ref.in_period ? "in_period" : "outside_period"}`)
      .join(";");
    lines.push(
      [
        row.stream_id,
        row.token,
        row.roles.join("|"),
        row.opening.accrued, row.movement.accrued, row.closing.accrued,
        row.opening.claimed, row.movement.claimed, row.closing.claimed,
        row.opening.settled, row.movement.settled, row.closing.settled,
        row.opening.refunded, row.movement.refunded, row.closing.refunded,
        row.opening.remaining, row.movement.remaining, row.closing.remaining,
        refs,
      ].map(csvCell).join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Minimal RFC 4180 reader for the detail CSV produced by `statementToCsv`. */
export function parseStatementCsv(textValue: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < textValue.length; i += 1) {
    const ch = textValue[i];
    if (quoted) {
      if (ch === '"' && textValue[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && textValue[i + 1] === "\n") i += 1;
      row.push(cell); cell = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) { row.push(cell); rows.push(row); }
  const [header, ...body] = rows;
  if (!header || header.join(",") !== STATEMENT_CSV_COLUMNS.join(",")) {
    throw new Error(`CSV header is not the statement detail header (${STATEMENT_CSV_COLUMNS.join(",")})`);
  }
  return body.map((cells) => cells.map(csvUnescape));
}

// ── Bundle + signature ───────────────────────────────────────────────────────

function sha256Hex(textValue: string): string {
  return createHash("sha256").update(textValue, "utf8").digest("hex");
}

function statementManifestDigest(unsigned: Omit<StatementManifest, "signature">): Buffer {
  return createHash("sha256")
    .update(STATEMENT_MANIFEST_PREFIX)
    .update(canonicalJson(unsigned))
    .digest();
}

/** Serialize a bundle to its deterministic byte form (canonical JSON + LF). */
export function serializeStatementBundle(bundle: StatementBundle): string {
  return `${canonicalJson(bundle)}\n`;
}

export function buildStatementBundle(statement: AccrualStatement, signer: Keypair): StatementBundle {
  const statementJson = canonicalJson(statement);
  const detailCsv = statementToCsv(statement);
  const files: Record<string, string> = {
    [STATEMENT_STREAM_FILE]: statementJson,
    [STATEMENT_DETAIL_FILE]: detailCsv,
  };
  const fileEntries: StatementManifestFile[] = [STATEMENT_STREAM_FILE, STATEMENT_DETAIL_FILE].map((path) => ({
    path,
    sha256: sha256Hex(files[path]!),
    bytes: Buffer.byteLength(files[path]!, "utf8"),
  }));
  const eventsReferenced = statement.streams.reduce((sum, row) => sum + row.event_refs.length, 0);
  const unsigned: Omit<StatementManifest, "signature"> = {
    schema: STATEMENT_SCHEMA,
    schema_version: STATEMENT_SCHEMA_VERSION,
    subject: statement.subject,
    period: statement.period,
    filters: statement.filters,
    as_of: statement.as_of,
    counts: {
      streams: statement.streams.length,
      tokens: statement.token_totals.length,
      events_referenced: eventsReferenced,
      retracted_events_excluded: statement.retractions.excluded_count,
    },
    retraction_note: statement.retractions.note,
    files: fileEntries,
    signer_public_key: signer.publicKey(),
  };
  const signature = signer.sign(statementManifestDigest(unsigned));
  const manifest: StatementManifest = {
    ...unsigned,
    signature: Buffer.from(signature).toString("base64"),
  };
  return { manifest, files };
}

export function generateStatementBundle(options: ComputeStatementOptions & { signer: Keypair }): StatementBundle {
  const statement = computeAccrualStatement(options);
  return buildStatementBundle(statement, options.signer);
}

// ── Offline verification ─────────────────────────────────────────────────────

export interface StatementVerification {
  ok: boolean;
  errors: string[];
  warnings: string[];
  streamCount: number;
  tokenCount: number;
  asOfLedger: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeBigInt(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function verifyBalancesShape(label: string, balances: unknown, errors: string[]): boolean {
  if (!isRecord(balances)) {
    errors.push(`${label} is missing or not an object`);
    return false;
  }
  let valid = true;
  for (const key of ["accrued", "claimed", "settled", "refunded", "remaining"]) {
    if (safeBigInt(balances[key]) === null) {
      errors.push(`${label}.${key} is missing or not a decimal integer string`);
      valid = false;
    }
  }
  return valid;
}

/**
 * Verify a signed statement bundle offline against the pinned operator key
 * (or the key named in the manifest when none is pinned — weaker, and the CLI
 * refuses it without an explicit escape). Checks the manifest signature, every
 * file's SHA-256 and byte length, statement structure and period/as-of
 * agreement with the manifest, per-stream and totalled reconciliation, the
 * retraction note, and the detail CSV header. Any tampering names its failure.
 */
export function verifyStatementBundle(
  bundle: StatementBundle,
  options: { pinnedPublicKey?: string } = {},
): StatementVerification {
  const errors: string[] = [];
  const warnings: string[] = [];
  const result = (streams = 0, tokens = 0, asOfLedger: number | null = null): StatementVerification => ({
    ok: errors.length === 0,
    errors,
    warnings,
    streamCount: streams,
    tokenCount: tokens,
    asOfLedger,
  });
  if (!isRecord(bundle) || !isRecord(bundle.manifest) || !isRecord(bundle.files)) {
    errors.push("bundle is not a signed statement bundle (expected manifest and files objects)");
    return result();
  }
  const manifest = bundle.manifest as unknown as Partial<StatementManifest>;
  if (manifest.schema !== STATEMENT_SCHEMA) {
    errors.push(`manifest schema is not ${STATEMENT_SCHEMA}`);
    return result();
  }
  if (manifest.schema_version !== STATEMENT_SCHEMA_VERSION) {
    errors.push(`manifest schema_version is not ${STATEMENT_SCHEMA_VERSION}`);
  }
  if (typeof manifest.signature !== "string" || typeof manifest.signer_public_key !== "string") {
    errors.push("manifest signature or signer_public_key is missing");
    return result();
  }
  if (!isRecord(manifest.subject) || typeof manifest.subject.address !== "string") {
    errors.push("manifest.subject.address is missing");
    return result();
  }
  if (!isRecord(manifest.period) || !Number.isInteger(manifest.period.from_ms) || !Number.isInteger(manifest.period.to_ms)) {
    errors.push("manifest.period is missing or not integer millisecond boundaries");
    return result();
  }
  if (!isRecord(manifest.as_of) || !Number.isInteger(manifest.as_of.seq) || !Number.isInteger(manifest.as_of.ledger)) {
    errors.push("manifest.as_of is missing or not integer seq/ledger");
    return result();
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    errors.push("manifest.files is missing or empty");
    return result();
  }

  const { signature, ...unsigned } = manifest as StatementManifest;
  const verifyKey = options.pinnedPublicKey ?? manifest.signer_public_key;
  if (options.pinnedPublicKey && options.pinnedPublicKey !== manifest.signer_public_key) {
    errors.push(
      `manifest signer ${manifest.signer_public_key} does not match the pinned operator key ${options.pinnedPublicKey}`,
    );
  }
  try {
    const valid = Keypair.fromPublicKey(verifyKey).verify(
      statementManifestDigest(unsigned),
      Buffer.from(signature, "base64"),
    );
    if (!valid) errors.push("manifest signature does not verify");
  } catch (err) {
    errors.push(`manifest signature cannot be checked: ${err instanceof Error ? err.message : String(err)}`);
  }

  // File hashes/bytes: every file named by the manifest must match exactly,
  // and no extra file may ride along outside the signed manifest.
  const manifestPaths = new Set<string>();
  for (const entry of manifest.files as StatementManifestFile[]) {
    if (!isRecord(entry) || typeof entry.path !== "string" || typeof entry.sha256 !== "string" || !Number.isInteger(entry.bytes)) {
      errors.push("manifest.files contains a malformed entry");
      continue;
    }
    manifestPaths.add(entry.path);
    const content = bundle.files[entry.path];
    if (typeof content !== "string") {
      errors.push(`${entry.path}: file is missing from the bundle`);
      continue;
    }
    const actualHash = sha256Hex(content);
    const actualBytes = Buffer.byteLength(content, "utf8");
    if (actualHash !== entry.sha256) {
      errors.push(`${entry.path}: sha256 does not match the manifest (tampered file)`);
    }
    if (actualBytes !== entry.bytes) {
      errors.push(`${entry.path}: byte length ${actualBytes} does not match manifest bytes ${entry.bytes}`);
    }
  }
  for (const path of Object.keys(bundle.files)) {
    if (!manifestPaths.has(path)) errors.push(`${path}: file is present in the bundle but not listed in the signed manifest`);
  }
  for (const required of STATEMENT_FILES) {
    if (!manifestPaths.has(required)) errors.push(`manifest.files is missing required file ${required}`);
  }

  // Statement contents: parse and re-check every invariant independently of
  // the file hash, so a bad statement is named even if it was re-signed.
  let statement: AccrualStatement | null = null;
  const statementText = bundle.files[STATEMENT_STREAM_FILE];
  if (typeof statementText === "string") {
    try {
      const parsed: unknown = JSON.parse(statementText);
      if (!isRecord(parsed)) throw new Error("not an object");
      statement = parsed as unknown as AccrualStatement;
    } catch (err) {
      errors.push(`${STATEMENT_STREAM_FILE}: not valid JSON (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  const detailCsv = bundle.files[STATEMENT_DETAIL_FILE];
  if (typeof detailCsv === "string") {
    const header = detailCsv.split(/\r?\n/, 1)[0];
    if (header !== STATEMENT_CSV_COLUMNS.join(",")) {
      errors.push(`${STATEMENT_DETAIL_FILE}: header is not the statement detail header`);
    }
  }

  if (statement !== null) {
    if (statement.schema !== STATEMENT_SCHEMA || statement.schema_version !== STATEMENT_SCHEMA_VERSION) {
      errors.push("statement.json schema does not match the manifest");
    }
    if (statement.subject?.address !== manifest.subject.address) {
      errors.push("statement.json subject.address does not match the manifest");
    }
    if (
      statement.period?.from_ms !== manifest.period.from_ms ||
      statement.period?.to_ms !== manifest.period.to_ms
    ) {
      errors.push("statement.json period does not match the manifest");
    }
    if (
      statement.as_of?.seq !== manifest.as_of.seq ||
      statement.as_of?.ledger !== manifest.as_of.ledger
    ) {
      errors.push("statement.json as_of does not match the manifest");
    }
    if (!isRecord(statement.retractions) || typeof statement.retractions.note !== "string") {
      errors.push("statement.json retractions note is missing");
    } else if (statement.retractions.note !== manifest.retraction_note) {
      errors.push("statement.json retraction note does not match the manifest");
    }
    if (!Array.isArray(statement.streams)) {
      errors.push("statement.json streams is not an array");
    } else {
      const totalsByToken = new Map<string, { stream_count: number; opening: ReturnType<typeof ZERO_ACC>; movement: ReturnType<typeof ZERO_ACC>; closing: ReturnType<typeof ZERO_ACC> }>();
      const grand = { stream_count: 0, opening: ZERO_ACC(), movement: ZERO_ACC(), closing: ZERO_ACC() };
      let streamsValid = true;
      statement.streams.forEach((row, index) => {
        const label = `stream ${row?.stream_id ?? `#${index}`}`;
        if (!isRecord(row) || typeof row.stream_id !== "string" || typeof row.token !== "string") {
          errors.push(`statement.json stream at index ${index} is malformed`);
          streamsValid = false;
          return;
        }
        if (!Array.isArray(row.roles) || !Array.isArray(row.event_refs)) {
          errors.push(`${label}: roles or event_refs is missing`);
          streamsValid = false;
          return;
        }
        if (
          !verifyBalancesShape(`${label}.opening`, row.opening, errors) ||
          !verifyBalancesShape(`${label}.movement`, row.movement, errors) ||
          !verifyBalancesShape(`${label}.closing`, row.closing, errors)
        ) {
          streamsValid = false;
          return;
        }
        try {
          assertBalancesReconcile(label, row.opening, row.movement, row.closing);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
          streamsValid = false;
        }
        const opening = balanceBigints(row.opening);
        const movement = balanceBigints(row.movement);
        const closing = balanceBigints(row.closing);
        let total = totalsByToken.get(row.token);
        if (total === undefined) {
          total = { stream_count: 0, opening: ZERO_ACC(), movement: ZERO_ACC(), closing: ZERO_ACC() };
          totalsByToken.set(row.token, total);
        }
        total.stream_count += 1;
        grand.stream_count += 1;
        for (const bucket of [total, grand]) {
          for (const key of ["accrued", "claimed", "settled", "refunded", "remaining"] as const) {
            bucket.opening[key] += opening[key];
            bucket.movement[key] += movement[key];
            bucket.closing[key] += closing[key];
          }
        }
      });
      if (streamsValid) {
        if (!Array.isArray(statement.token_totals)) {
          errors.push("statement.json token_totals is not an array");
        } else {
          if (statement.token_totals.length !== totalsByToken.size) {
            errors.push(`statement.json token_totals has ${statement.token_totals.length} rows, expected ${totalsByToken.size}`);
          }
          for (const total of statement.token_totals) {
            const expected = totalsByToken.get(total?.token ?? "");
            if (!expected) {
              errors.push(`statement.json token_totals names unknown token ${String(total?.token)}`);
              continue;
            }
            if (total.stream_count !== expected.stream_count) {
              errors.push(`token ${total.token}: stream_count ${total.stream_count} != ${expected.stream_count} streams present`);
            }
            for (const part of ["opening", "movement", "closing"] as const) {
              if (!verifyBalancesShape(`token ${total.token}.${part}`, total[part], errors)) continue;
              const actual = balanceBigints(total[part]);
              for (const key of ["accrued", "claimed", "settled", "refunded", "remaining"] as const) {
                if (actual[key] !== expected[part][key]) {
                  errors.push(`token ${total.token}.${part}.${key} does not reconcile to the stream rows`);
                }
              }
            }
          }
        }
        if (!isRecord(statement.totals)) {
          errors.push("statement.json totals is missing");
        } else {
          if (statement.totals.stream_count !== grand.stream_count) {
            errors.push(`statement.json totals.stream_count ${statement.totals.stream_count} != ${grand.stream_count} streams present`);
          }
          if (statement.totals.token_count !== totalsByToken.size) {
            errors.push(`statement.json totals.token_count ${statement.totals.token_count} != ${totalsByToken.size} tokens present`);
          }
          for (const part of ["opening", "movement", "closing"] as const) {
            if (!verifyBalancesShape(`totals.${part}`, statement.totals[part], errors)) continue;
            const actual = balanceBigints(statement.totals[part]);
            for (const key of ["accrued", "claimed", "settled", "refunded", "remaining"] as const) {
              if (actual[key] !== grand[part][key]) {
                errors.push(`statement.json totals.${part}.${key} does not reconcile to the stream rows`);
              }
            }
          }
        }
      }
      if (manifest.counts?.streams !== statement.streams.length) {
        errors.push(`manifest counts.streams ${manifest.counts?.streams} != ${statement.streams.length} streams present`);
      }
      if (
        Array.isArray(statement.token_totals) &&
        manifest.counts?.tokens !== statement.token_totals.length
      ) {
        errors.push(`manifest counts.tokens ${manifest.counts?.tokens} != ${statement.token_totals.length} tokens present`);
      }
    }
    const refsCount = Array.isArray(statement.streams)
      ? statement.streams.reduce((sum, row) => sum + (Array.isArray(row?.event_refs) ? row.event_refs.length : 0), 0)
      : 0;
    if (manifest.counts?.events_referenced !== refsCount) {
      errors.push(`manifest counts.events_referenced ${manifest.counts?.events_referenced} != ${refsCount} event references present`);
    }
  }

  const streamCount = statement && Array.isArray(statement.streams) ? statement.streams.length : 0;
  const tokenCount = statement && Array.isArray(statement.token_totals) ? statement.token_totals.length : 0;
  return result(streamCount, tokenCount, Number.isInteger(manifest.as_of?.ledger) ? manifest.as_of.ledger : null);
}
