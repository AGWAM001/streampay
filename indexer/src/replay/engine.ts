import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { StreamStore } from "../store.js";
import type { DecodedEvent, EventValue, Stream } from "../types.js";
import { redactDecodedEvent } from "../redaction.js";
import { buildMerkleTree } from "../proof.js";
import { compareStreamIds } from "../sharding/sharded-store.js";
import { ReplayCheckpointStore, type ReplayCheckpoint } from "./checkpoint.js";
import {
  CURRENT_EVENT_SCHEMA_VERSION,
  defaultUpcasterRegistry,
  type UpcasterRegistry,
} from "./upcasters.js";

export const REPLAY_STATE_LEAF_PREFIX = "STREAMPAY_REPLAY_STATE_LEAF_V1\0";
export const DEFAULT_REPLAY_RANGE_SIZE = 1_000;

/** A journal row, before upcasting. `payload` is whatever the journal stored. */
export interface ReplayEventRow {
  id: string;
  streamId: string | null;
  name: string;
  ledger: number;
  ledgerClosedAt: string;
  payload: unknown;
  schemaVersion?: number;
  txHash?: string | null;
}

export interface ReplaySource {
  /** Rows with `fromLedger <= ledger <= toLedger`, ordered by ledger then id. */
  readRange(fromLedger: number, toLedger: number): ReplayEventRow[];
}

/** Malformed or truncated journal data: replay refuses rather than guessing. */
export class ReplayFixtureError extends Error {
  constructor(readonly eventId: string, readonly reason: string) {
    super(`replay fixture ${eventId} is unusable: ${reason}`);
    this.name = "ReplayFixtureError";
  }
}

export interface ReplayRunOptions {
  /** Checkpoint key; one job per contract/projection. */
  job: string;
  contractId: string;
  fromLedger: number;
  toLedger: number;
  /** Ledgers per replay range. Ranges are the unit of parallelism and checkpointing. */
  rangeSize?: number;
  /** Ranges prepared concurrently. Application stays ledger-ordered. */
  concurrency?: number;
  /** Redact addresses exactly as the live read paths do. */
  redact?: boolean;
  /** Header written to the checkpoint, so a test can pin "today". */
  now?: () => string;
  registry?: UpcasterRegistry;
  /** Called after a range has been applied and checkpointed. Throwing aborts the run. */
  onRangeApplied?: (report: ReplayRangeReport) => void;
}

export interface ReplayRangeReport {
  fromLedger: number;
  toLedger: number;
  events: number;
  duplicates: number;
  /** Events whose payload crossed at least one upcaster step. */
  upcast: number;
  /** Cumulative Merkle root of the projected state after this range. */
  stateRoot: string;
}

export interface ReplayResult {
  job: string;
  fromLedger: number;
  toLedger: number;
  /** Watermark the run resumed from, `null` for a fresh replay. */
  resumedFrom: number | null;
  ranges: ReplayRangeReport[];
  events: number;
  upcast: number;
  skippedRanges: number;
  stateRoot: string;
}

/** Options for {@link ReplayEngine.dryRun} (#890). */
export interface ReplayDryRunOptions extends ReplayRunOptions {
  /**
   * Max detail entries kept per report section (created/updated/cancelled/
   * balances/errors). Counts stay exact when detail is truncated.
   * Default {@link DEFAULT_DRY_RUN_MAX_DETAIL}.
   */
  maxDetail?: number;
  /**
   * Preview the whole range even where the job checkpoint would make a real
   * replay skip it. Already-journalled events then report as duplicates,
   * which is how an already-applied range shows zero changes. Default false:
   * mirror `run()` and skip checkpointed ranges.
   */
  ignoreCheckpoint?: boolean;
  /**
   * Preview against an empty shadow store instead of a copy of the live
   * projection/journal — i.e. what a rebuild-from-scratch would create.
   * Implies `ignoreCheckpoint`. Default false.
   */
  emptyShadow?: boolean;
}

export const DEFAULT_DRY_RUN_MAX_DETAIL = 100;

export interface ReplayFieldChange {
  field: string;
  before: string | number | boolean | null;
  after: string | number | boolean | null;
}

export interface ReplayStreamChange {
  streamId: string;
  /**
   * Mutually exclusive: a stream absent before is `created` (even if it also
   * ends cancelled — `statusAfter` shows that), an existing stream that
   * transitions into `cancelled` is `cancelled`, any other change `updated`.
   */
  kind: "created" | "updated" | "cancelled";
  statusBefore: string | null;
  statusAfter: string;
  changes: ReplayFieldChange[];
}

export interface ReplayBalanceChange {
  streamId: string;
  /** One of deposit / withdrawn / recipient_amount / sender_amount. */
  field: string;
  before: string | null;
  after: string | null;
}

/** A row the pipeline refused (upcaster mismatch, malformed payload, …). */
export interface ReplayDryRunError {
  eventId: string;
  streamId: string | null;
  name: string;
  ledger: number;
  /** `ErrorName: message`, e.g. a `MissingUpcasterError` mid-range. */
  error: string;
}

export interface ReplayDryRunReport {
  mode: "dry-run";
  job: string;
  fromLedger: number;
  toLedger: number;
  /** Watermark a real run would resume from; `null` when none/ignored. */
  resumedFrom: number | null;
  skippedRanges: number;
  /** The job checkpoint as found; a dry-run never advances it. */
  checkpointWatermark: number | null;
  counts: {
    /** Rows read in the non-skipped ranges. */
    events: number;
    /** Rows projected onto the shadow store. */
    applied: number;
    /** Rows already journalled (incl. repeats inside the range). */
    duplicates: number;
    /** Rows journalled but not projected (stream-less, non-projecting, monotonic guard). */
    skipped: number;
    /** Rows refused with an error entry; never silently skipped. */
    errors: number;
    upcast: number;
    created: number;
    updated: number;
    cancelled: number;
    /** Streams whose deposit/withdrawn/settlement amounts changed. */
    balancesChanged: number;
    unchanged: number;
  };
  created: ReplayStreamChange[];
  updated: ReplayStreamChange[];
  cancelled: ReplayStreamChange[];
  balances: ReplayBalanceChange[];
  errors: ReplayDryRunError[];
  truncation: {
    /** True when any detail section was cut to `limit` entries. */
    truncated: boolean;
    limit: number;
    omitted: { created: number; updated: number; cancelled: number; balances: number; errors: number };
    note: string | null;
  };
  stateRootBefore: string;
  /** Root the shadow store reached — what a real replay would checkpoint. */
  stateRootAfter: string;
}

interface ReplayRange {
  fromLedger: number;
  toLedger: number;
}

interface PreparedRange {
  range: ReplayRange;
  events: DecodedEvent[];
  upcast: number;
}

function sha256Hex(parts: Array<string | Buffer>): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
}

/**
 * Canonical JSON for a projected stream. Field order is fixed here rather than
 * inherited from object insertion order, so two runs that project the same
 * state hash identically regardless of which component built the row.
 */
export function canonicalStreamState(stream: Stream): string {
  const ordered: Record<string, string | number | boolean | null> = {
    streamId: stream.streamId,
    sender: stream.sender ?? null,
    recipient: stream.recipient ?? null,
    token: stream.token ?? null,
    deposit: stream.deposit ?? null,
    withdrawn: stream.withdrawn,
    startTime: stream.startTime ?? null,
    endTime: stream.endTime ?? null,
    cancelable: stream.cancelable ?? null,
    status: stream.status,
    cancelled_by: stream.cancelled_by ?? null,
    recipient_amount: stream.recipient_amount ?? null,
    sender_amount: stream.sender_amount ?? null,
    refund_target: stream.refund_target ?? null,
    lastLedger: stream.lastLedger,
    updatedAt: stream.updatedAt,
  };
  return JSON.stringify(ordered);
}

/**
 * Merkle root over the projected state: one domain-separated leaf per stream,
 * ordered by stream id and folded with the same tree builder the checkpoint /
 * light-client proofs use. Same streams in, same root out — on any machine.
 */
export function computeReplayStateRoot(streams: readonly Stream[]): string {
  const leaves = [...streams]
    .sort((a, b) => compareStreamIds(a.streamId, b.streamId))
    .map((stream) => sha256Hex([REPLAY_STATE_LEAF_PREFIX, canonicalStreamState(stream)]));
  return buildMerkleTree(leaves).root;
}

function assertFiniteLedger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer ledger (got ${value})`);
  }
}

/** Splits `[fromLedger, toLedger]` into inclusive, ascending, disjoint ranges. */
export function planReplayRanges(fromLedger: number, toLedger: number, rangeSize: number): ReplayRange[] {
  assertFiniteLedger(fromLedger, "fromLedger");
  assertFiniteLedger(toLedger, "toLedger");
  if (!Number.isSafeInteger(rangeSize) || rangeSize < 1) {
    throw new RangeError(`rangeSize must be a positive integer (got ${rangeSize})`);
  }
  if (toLedger < fromLedger) return [];
  const ranges: ReplayRange[] = [];
  for (let start = fromLedger; start <= toLedger; start += rangeSize) {
    ranges.push({ fromLedger: start, toLedger: Math.min(toLedger, start + rangeSize - 1) });
  }
  return ranges;
}

/**
 * Replays a journal range into a projection, deterministically:
 *
 *   read range -> upcast to the current schema -> redact -> project
 *
 * Ranges are read and upcast concurrently, but applied in ascending ledger
 * order, so events for one stream always reach the projection in the order the
 * chain emitted them. Progress is checkpointed per range with the Merkle root it
 * produced, which makes a run resumable (`watermark`) and its result verifiable
 * (`stateRoot`).
 *
 * Fail-closed: an unknown/missing upcaster, a payload from a future schema, or
 * malformed journal data aborts the run before the affected range is applied or
 * checkpointed, so a partial run never looks like a completed one.
 */
export class ReplayEngine {
  readonly checkpoints: ReplayCheckpointStore;

  constructor(
    private readonly store: StreamStore,
    private readonly source: ReplaySource,
  ) {
    this.checkpoints = new ReplayCheckpointStore(store.db);
  }

  /** The durable progress for a job, without running it. */
  checkpoint(job: string): ReplayCheckpoint | undefined {
    return this.checkpoints.get(job);
  }

  async run(options: ReplayRunOptions): Promise<ReplayResult> {
    const {
      job,
      contractId,
      fromLedger,
      toLedger,
      rangeSize = DEFAULT_REPLAY_RANGE_SIZE,
      concurrency = 1,
      redact = true,
      registry = defaultUpcasterRegistry,
      now = () => new Date().toISOString(),
    } = options;

    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError(`concurrency must be a positive integer (got ${concurrency})`);
    }

    const allRanges = planReplayRanges(fromLedger, toLedger, rangeSize);
    const checkpoint = this.checkpoints.get(job);
    const watermark = checkpoint?.watermark ?? null;
    const pending = watermark === null
      ? allRanges
      : allRanges.filter((range) => range.toLedger > watermark);
    const skippedRanges = allRanges.length - pending.length;

    const reports: ReplayRangeReport[] = [];
    const prepared = new Map<number, Promise<PreparedRange>>();
    let started = 0;

    const startNext = (): void => {
      if (started >= pending.length) return;
      const index = started++;
      prepared.set(
        index,
        this.prepareRange(pending[index], contractId, registry, redact),
      );
    };
    for (let i = 0; i < Math.min(concurrency, pending.length); i++) startNext();

    for (let index = 0; index < pending.length; index++) {
      const range = pending[index];
      const outcome = await prepared.get(index)!;
      prepared.delete(index);
      const report = this.applyRange(range, outcome);
      this.checkpoints.record(job, range.toLedger, report.stateRoot, now());
      reports.push(report);
      options.onRangeApplied?.(report);
      startNext();
    }

    const last = reports[reports.length - 1];
    const stateRoot = last?.stateRoot
      ?? checkpoint?.stateRoot
      ?? computeReplayStateRoot(this.store.listAllStreams());

    return {
      job,
      fromLedger,
      toLedger,
      resumedFrom: pending.length === allRanges.length ? null : watermark,
      ranges: reports,
      events: reports.reduce((sum, report) => sum + report.events, 0),
      upcast: reports.reduce((sum, report) => sum + report.upcast, 0),
      skippedRanges,
      stateRoot,
    };
  }

  /**
   * Dry-run (#890): run the same decode/upcast/apply pipeline as `run()`
   * against a scratch shadow store, then diff the shadow projection against
   * the live one. The live store is only read — the shadow is a separate
   * in-memory database seeded with a copy of the `streams` projection and
   * `events` journal (the two tables projection reads), so checkpoints,
   * outbox intents and webhook deliveries cannot be touched, and nothing is
   * checkpointed. Ranges are applied sequentially in ledger order.
   *
   * Unlike `run()`, a row the pipeline refuses (upcaster version mismatch,
   * malformed payload, projection error) does not abort the preview: it is
   * reported as an error entry and the remaining rows still preview, so an
   * operator sees the whole range's outcome in one report. A real `run()`
   * over the same range would still fail closed on that row.
   */
  async dryRun(options: ReplayDryRunOptions): Promise<ReplayDryRunReport> {
    const {
      job,
      contractId,
      fromLedger,
      toLedger,
      rangeSize = DEFAULT_REPLAY_RANGE_SIZE,
      redact = true,
      registry = defaultUpcasterRegistry,
      maxDetail = DEFAULT_DRY_RUN_MAX_DETAIL,
      emptyShadow = false,
    } = options;
    const ignoreCheckpoint = emptyShadow || (options.ignoreCheckpoint ?? false);
    if (!Number.isSafeInteger(maxDetail) || maxDetail < 0) {
      throw new RangeError(`maxDetail must be a non-negative integer (got ${maxDetail})`);
    }

    const allRanges = planReplayRanges(fromLedger, toLedger, rangeSize);
    const checkpoint = this.checkpoints.get(job);
    const watermark = checkpoint?.watermark ?? null;
    const pending = ignoreCheckpoint || watermark === null
      ? allRanges
      : allRanges.filter((range) => range.toLedger > watermark);
    const skippedRanges = allRanges.length - pending.length;

    const before = emptyShadow ? [] : this.store.listAllStreams();
    const shadow = new StreamStore(":memory:");
    try {
      if (!emptyShadow) copyProjectionTables(this.store.db, shadow.db);

      const counts = {
        events: 0, applied: 0, duplicates: 0, skipped: 0, errors: 0, upcast: 0,
        created: 0, updated: 0, cancelled: 0, balancesChanged: 0, unchanged: 0,
      };
      const errors: ReplayDryRunError[] = [];

      for (const range of pending) {
        let rows: ReplayEventRow[];
        try {
          rows = this.source.readRange(range.fromLedger, range.toLedger);
        } catch (err) {
          // A source-level refusal (e.g. broken journal JSON in the SQLite
          // source) is an error entry for the range, not a silent skip.
          counts.errors += 1;
          errors.push({
            eventId: err instanceof ReplayFixtureError ? err.eventId : "(range)",
            streamId: null,
            name: "(range)",
            ledger: range.fromLedger,
            error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          });
          continue;
        }
        for (const row of rows) {
          counts.events += 1;
          try {
            const prepared = this.prepareRow(row, contractId, registry, redact);
            if (prepared.upcast) counts.upcast += 1;
            const outcome = shadow.projectEvent(prepared.event);
            if (outcome.duplicate) counts.duplicates += 1;
            else if (outcome.projectionSkipped) counts.skipped += 1;
            else counts.applied += 1;
          } catch (err) {
            counts.errors += 1;
            errors.push({
              eventId: row.id,
              streamId: row.streamId,
              name: row.name,
              ledger: row.ledger,
              error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
            });
          }
        }
      }

      const after = shadow.listAllStreams();
      const diff = diffStreams(before, after);
      counts.created = diff.created.length;
      counts.updated = diff.updated.length;
      counts.cancelled = diff.cancelled.length;
      counts.balancesChanged = new Set(diff.balances.map((b) => b.streamId)).size;
      counts.unchanged = diff.unchanged;

      const omitted = {
        created: Math.max(0, diff.created.length - maxDetail),
        updated: Math.max(0, diff.updated.length - maxDetail),
        cancelled: Math.max(0, diff.cancelled.length - maxDetail),
        balances: Math.max(0, diff.balances.length - maxDetail),
        errors: Math.max(0, errors.length - maxDetail),
      };
      const truncated = Object.values(omitted).some((n) => n > 0);

      return {
        mode: "dry-run",
        job,
        fromLedger,
        toLedger,
        resumedFrom: ignoreCheckpoint || pending.length === allRanges.length ? null : watermark,
        skippedRanges,
        checkpointWatermark: watermark,
        counts,
        created: diff.created.slice(0, maxDetail),
        updated: diff.updated.slice(0, maxDetail),
        cancelled: diff.cancelled.slice(0, maxDetail),
        balances: diff.balances.slice(0, maxDetail),
        errors: errors.slice(0, maxDetail),
        truncation: {
          truncated,
          limit: maxDetail,
          omitted,
          note: truncated
            ? `detail truncated to ${maxDetail} entries per section; counts are exact`
            : null,
        },
        stateRootBefore: computeReplayStateRoot(before),
        stateRootAfter: computeReplayStateRoot(after),
      };
    } finally {
      shadow.close();
    }
  }

  /** Reads and upcasts one range. Touches no shared state, so ranges run in parallel. */
  private async prepareRange(
    range: ReplayRange,
    contractId: string,
    registry: UpcasterRegistry,
    redact: boolean,
  ): Promise<PreparedRange> {
    const rows = this.source.readRange(range.fromLedger, range.toLedger);
    const events: DecodedEvent[] = [];
    let upcast = 0;

    for (const row of rows) {
      const prepared = this.prepareRow(row, contractId, registry, redact);
      if (prepared.upcast) upcast += 1;
      events.push(prepared.event);
    }

    return { range, events, upcast };
  }

  /** Decode/upcast/redact one journal row — the exact step `run` and `dryRun` share. */
  private prepareRow(
    row: ReplayEventRow,
    contractId: string,
    registry: UpcasterRegistry,
    redact: boolean,
  ): { event: DecodedEvent; upcast: boolean } {
    const data = this.readPayload(row);
    const version = row.schemaVersion ?? CURRENT_EVENT_SCHEMA_VERSION;
    const result = registry.upcast(row.name, version, data);
    const event: DecodedEvent = {
      id: row.id,
      pagingToken: row.id,
      ledger: row.ledger,
      ledgerClosedAt: row.ledgerClosedAt,
      contractId,
      name: row.name,
      streamId: row.streamId,
      data: result.data,
      ...(row.txHash ? { txHash: row.txHash } : {}),
    };
    return { event: redactDecodedEvent(event, redact), upcast: result.version !== version };
  }

  /** Rejects truncated or structurally wrong payloads instead of projecting them. */
  private readPayload(row: ReplayEventRow): Record<string, EventValue> {
    if (!Number.isSafeInteger(row.ledger) || row.ledger < 0) {
      throw new ReplayFixtureError(row.id, `invalid ledger ${row.ledger}`);
    }
    const payload = row.payload;
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      throw new ReplayFixtureError(row.id, `payload is ${payload === null ? "null" : Array.isArray(payload) ? "an array" : typeof payload}, expected an object`);
    }
    return payload as Record<string, EventValue>;
  }

  /** Applies one prepared range in ledger order and hashes the resulting state. */
  private applyRange(range: ReplayRange, prepared: PreparedRange): ReplayRangeReport {
    let duplicates = 0;
    for (const event of prepared.events) {
      // Idempotent: a range replayed after a crash re-reports its rows as
      // duplicates instead of re-projecting them.
      if (this.store.projectEvent(event).duplicate) duplicates += 1;
    }
    return {
      fromLedger: range.fromLedger,
      toLedger: range.toLedger,
      events: prepared.events.length - duplicates,
      duplicates,
      upcast: prepared.upcast,
      stateRoot: computeReplayStateRoot(this.store.listAllStreams()),
    };
  }
}

/** Journal-backed source: reads committed rows straight out of the indexer DB. */
export class SqliteReplaySource implements ReplaySource {
  private readonly hasSchemaVersion: boolean;

  constructor(private readonly db: Database.Database) {
    const columns = this.db.pragma("table_info(events)") as Array<{ name: string }>;
    this.hasSchemaVersion = columns.some((column) => column.name === "schema_version");
  }

  readRange(fromLedger: number, toLedger: number): ReplayEventRow[] {
    const versionColumn = this.hasSchemaVersion ? ", schema_version" : "";
    const rows = this.db
      .prepare(`SELECT id, stream_id, name, ledger, ledger_closed_at, tx_hash, payload${versionColumn}
        FROM events WHERE ledger >= ? AND ledger <= ? ORDER BY ledger ASC, id ASC`)
      .all(fromLedger, toLedger) as Array<{
        id: string;
        stream_id: string | null;
        name: string;
        ledger: number;
        ledger_closed_at: string;
        tx_hash: string | null;
        payload: string;
        schema_version?: number | null;
      }>;

    return rows.map((row) => {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload);
      } catch (err) {
        throw new ReplayFixtureError(row.id, `payload is not JSON (${(err as Error).message})`);
      }
      return {
        id: row.id,
        streamId: row.stream_id,
        name: row.name,
        ledger: Number(row.ledger),
        ledgerClosedAt: row.ledger_closed_at,
        payload,
        ...(row.schema_version === undefined || row.schema_version === null
          ? {}
          : { schemaVersion: Number(row.schema_version) }),
        txHash: row.tx_hash,
      };
    });
  }
}

/** Fixture-backed source: the pinned historical corpus the CI gate replays. */
export class ArrayReplaySource implements ReplaySource {
  private readonly rows: ReplayEventRow[];

  constructor(rows: readonly ReplayEventRow[]) {
    this.rows = [...rows];
  }

  readRange(fromLedger: number, toLedger: number): ReplayEventRow[] {
    return this.rows
      .filter((row) => row.ledger >= fromLedger && row.ledger <= toLedger)
      .sort((a, b) => (a.ledger === b.ledger ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.ledger - b.ledger));
  }
}

/**
 * Seeds a shadow store with the live projection + journal. Only these two
 * tables feed `projectEvent` (the row fold reads `events`, the monotonic
 * guard reads `streams`); checkpoints/outbox/webhooks are deliberately not
 * copied, so a dry-run cannot emit or advance anything. Column intersection
 * keeps the copy working across additive schema migrations.
 */
function copyProjectionTables(source: Database.Database, shadow: Database.Database): void {
  for (const table of ["streams", "events"] as const) {
    const sourceColumns = (source.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name);
    const shadowColumns = new Set(
      (shadow.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name),
    );
    const columns = sourceColumns.filter((c) => shadowColumns.has(c));
    if (columns.length === 0) continue;
    const rows = source.prepare(`SELECT ${columns.join(", ")} FROM ${table}`).all() as Array<Record<string, unknown>>;
    const insert = shadow.prepare(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    );
    shadow.transaction(() => {
      for (const row of rows) insert.run(...columns.map((c) => row[c] ?? null));
    })();
  }
}

const DIFF_FIELDS = [
  "sender", "recipient", "token", "deposit", "withdrawn", "startTime", "endTime",
  "cancelable", "status", "cancelled_by", "recipient_amount", "sender_amount",
  "refund_target", "lastLedger", "updatedAt",
] as const;

const BALANCE_FIELDS = ["deposit", "withdrawn", "recipient_amount", "sender_amount"] as const;

function fieldValue(stream: Stream | undefined, field: (typeof DIFF_FIELDS)[number]): string | number | boolean | null {
  if (!stream) return null;
  const value = stream[field];
  return value === undefined ? null : value;
}

/** Before/after projection diff for a dry-run report. Exported for tests/reuse. */
export function diffStreams(
  before: readonly Stream[],
  after: readonly Stream[],
): {
  created: ReplayStreamChange[];
  updated: ReplayStreamChange[];
  cancelled: ReplayStreamChange[];
  balances: ReplayBalanceChange[];
  unchanged: number;
} {
  const beforeById = new Map(before.map((s) => [s.streamId, s]));
  const created: ReplayStreamChange[] = [];
  const updated: ReplayStreamChange[] = [];
  const cancelled: ReplayStreamChange[] = [];
  const balances: ReplayBalanceChange[] = [];
  let unchanged = 0;

  const sortedAfter = [...after].sort((a, b) => compareStreamIds(a.streamId, b.streamId));
  for (const stream of sortedAfter) {
    const prior = beforeById.get(stream.streamId);
    const changes: ReplayFieldChange[] = [];
    for (const field of DIFF_FIELDS) {
      const b = fieldValue(prior, field);
      const a = fieldValue(stream, field);
      if (b !== a) changes.push({ field, before: b, after: a });
    }
    if (prior && changes.length === 0) {
      unchanged += 1;
      continue;
    }
    for (const field of BALANCE_FIELDS) {
      const b = fieldValue(prior, field);
      const a = fieldValue(stream, field);
      if (b !== a) {
        balances.push({
          streamId: stream.streamId,
          field,
          before: b === null ? null : String(b),
          after: a === null ? null : String(a),
        });
      }
    }
    const change: ReplayStreamChange = {
      streamId: stream.streamId,
      kind: !prior ? "created" : stream.status === "cancelled" && prior.status !== "cancelled" ? "cancelled" : "updated",
      statusBefore: prior?.status ?? null,
      statusAfter: stream.status,
      changes,
    };
    if (change.kind === "created") created.push(change);
    else if (change.kind === "cancelled") cancelled.push(change);
    else updated.push(change);
  }
  return { created, updated, cancelled, balances, unchanged };
}

/** Machine-readable dry-run report (bounded by the report's own truncation). */
export function formatReplayDryRunJson(report: ReplayDryRunReport): string {
  return JSON.stringify(report, null, 2);
}

/** Human-readable dry-run report; mirrors the JSON counts exactly. */
export function formatReplayDryRunReport(report: ReplayDryRunReport): string {
  const c = report.counts;
  const lines: string[] = [];
  lines.push(
    `DRY RUN — nothing was changed. Replay of ledgers ${report.fromLedger}..${report.toLedger} ` +
      `(job ${report.job}) would apply ${c.applied} of ${c.events} events` +
      (report.skippedRanges > 0 ? `; ${report.skippedRanges} checkpointed range(s) skipped` : "") +
      ".",
  );
  lines.push(
    `events: applied=${c.applied} duplicates=${c.duplicates} skipped=${c.skipped} errors=${c.errors} upcast=${c.upcast}`,
  );
  lines.push(
    `streams: created=${c.created} updated=${c.updated} cancelled=${c.cancelled} ` +
      `balances-changed=${c.balancesChanged} unchanged=${c.unchanged}`,
  );
  lines.push(`state root: ${report.stateRootBefore} -> ${report.stateRootAfter}`);
  const section = (title: string, entries: ReplayStreamChange[], omitted: number) => {
    if (entries.length === 0 && omitted === 0) return;
    lines.push(`${title}:`);
    for (const entry of entries) {
      const fields = entry.changes.map((ch) => `${ch.field}: ${ch.before ?? "-"} -> ${ch.after ?? "-"}`).join(", ");
      lines.push(`  stream ${entry.streamId} (${entry.statusBefore ?? "-"} -> ${entry.statusAfter}) ${fields}`);
    }
    if (omitted > 0) lines.push(`  … ${omitted} more (truncated)`);
  };
  section("created", report.created, report.truncation.omitted.created);
  section("updated", report.updated, report.truncation.omitted.updated);
  section("cancelled", report.cancelled, report.truncation.omitted.cancelled);
  if (report.balances.length > 0 || report.truncation.omitted.balances > 0) {
    lines.push("balances:");
    for (const b of report.balances) {
      lines.push(`  stream ${b.streamId} ${b.field}: ${b.before ?? "-"} -> ${b.after ?? "-"}`);
    }
    if (report.truncation.omitted.balances > 0) {
      lines.push(`  … ${report.truncation.omitted.balances} more (truncated)`);
    }
  }
  if (report.errors.length > 0 || report.truncation.omitted.errors > 0) {
    lines.push("errors:");
    for (const e of report.errors) {
      lines.push(`  ${e.eventId} (${e.name}, ledger ${e.ledger}) ${e.error}`);
    }
    if (report.truncation.omitted.errors > 0) {
      lines.push(`  … ${report.truncation.omitted.errors} more (truncated)`);
    }
  }
  if (report.truncation.note) lines.push(`note: ${report.truncation.note}`);
  return lines.join("\n");
}
