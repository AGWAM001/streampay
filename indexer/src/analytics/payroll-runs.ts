/**
 * Payroll analytics layer (issue #824).
 *
 * Sits on top of the materialized stream facts (`StreamFactStore`) and a
 * sender-scoped mapping model (pay runs, cost centres, assignment history).
 * Mapping is off-chain metadata: no on-chain state changes, no contract call.
 *
 * Accounting rules, documented in docs/PAYROLL_ANALYTICS.md:
 * - Amounts are BigInt smallest units, serialized as decimal strings, and are
 *   never summed across tokens. Every total is per token.
 * - A stream's assignment for a reporting period is the assignment whose
 *   `effective_from_ms` is the latest one at or before the period end
 *   (`to_ms`). Reassigning a stream mid-period therefore applies to the whole
 *   period that ends at or after the effective time; earlier periods keep the
 *   assignment that was effective at their own end.
 * - `funded`/`claimed`/`settled`/`refunded` are lifetime flows. `*_in_period`
 *   values count journal events whose event time falls inside [from_ms, to_ms].
 * - `remaining_liability` is escrow still held (deposit - claimed - settled -
 *   refunded) and `upcoming_liability` is scheduled accrual still to release
 *   from the period end through each stream's scheduled end, capped by escrow.
 * - Forecast accrual integrates the piecewise release schedule (rate ladder,
 *   rate changes, pauses, cancellations); it never multiplies a nominal rate
 *   by wall-clock time after a pause or cancellation.
 */
import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import {
  factAccrualInRange,
  factRemainingEscrow,
  factUnclaimed,
  factUpcomingLiability,
  type FactWatermark,
  type StreamFactState,
  type StreamFactStore,
} from "../facts/stream-facts.js";
import { exactMedianBigInt } from "./fold.js";

export const PAYROLL_SCHEMA_VERSION = "streampay.payroll-analytics/v1";
export const PAYROLL_EXPORT_SCHEMA = "streampay.payroll-run-export/v1";
export const MAX_PAYROLL_PAGE = 200;
export const MAX_PAYROLL_STREAMS_PER_QUERY = 10_000;

export class PayrollError extends Error {
  constructor(
    readonly code:
      | "invalid_input"
      | "run_not_found"
      | "centre_not_found"
      | "stream_not_found"
      | "stream_not_owned"
      | "duplicate",
    message: string,
  ) {
    super(message);
  }
}

export interface PayrollRun {
  id: string;
  sender: string;
  name: string;
  description: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface PayrollCostCentre {
  id: string;
  sender: string;
  code: string;
  name: string;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface PayrollAssignment {
  stream_id: string;
  sender: string;
  run_id: string;
  cost_centre_id: string | null;
  effective_from_ms: number;
  assigned_at_ms: number;
}

export interface PayrollPeriodInput {
  sender: string;
  fromMs: number;
  toMs: number;
}

export interface PayrollTokenTotals {
  token: string;
  headcount: number;
  funded_lifetime: string;
  claimed_lifetime: string;
  settled_lifetime: string;
  refunded_lifetime: string;
  remaining_liability: string;
  upcoming_liability: string;
  avg_rate_per_second: string;
  median_rate_per_second: string | null;
  funded_in_period: string;
  claimed_in_period: string;
  settled_in_period: string;
  refunded_in_period: string;
  scheduled_accrual_in_period: string;
  /** scheduled_accrual_in_period - (claimed_in_period + settled_in_period). */
  variance: string;
  unclaimed_at_end: string;
  pauses_ms_in_period: number;
  cancelled_in_period: number;
  topped_up_in_period: string;
  rate_changes_in_period: number;
}

export interface PayrollRunSummary {
  schema_version: string;
  sender: string;
  run_id: string;
  run_name: string;
  from_ms: number;
  to_ms: number;
  as_of_ms: number;
  assignment_rule: "effective_at_period_end";
  tokens: PayrollTokenTotals[];
  watermark: FactWatermark;
}

export interface PayrollCentreRow extends PayrollTokenTotals {
  cost_centre_id: string | null;
  code: string | null;
  name: string | null;
}

export interface PayrollCentresReport {
  schema_version: string;
  sender: string;
  run_id: string | null;
  from_ms: number;
  to_ms: number;
  as_of_ms: number;
  assignment_rule: "effective_at_period_end";
  centres: PayrollCentreRow[];
  watermark: FactWatermark;
}

export interface PayrollVarianceRow {
  token: string;
  scheduled_accrual: string;
  nominal_naive_projection: string;
  claimed: string;
  settled: string;
  refunded: string;
  variance: string;
  unclaimed_accrued_at_end: string;
  explanation: {
    pauses_ms: number;
    cancelled_streams: number;
    topped_up: string;
    rate_changes: number;
    paused_streams_at_end: number;
  };
}

export interface PayrollForecastVsActual {
  schema_version: string;
  sender: string;
  run_id: string;
  from_ms: number;
  to_ms: number;
  as_of_ms: number;
  assignment_rule: "effective_at_period_end";
  tokens: PayrollVarianceRow[];
  watermark: FactWatermark;
}

export interface PayrollAnalyticsOptions {
  now?: () => number;
}

interface StreamAccumulator {
  state: StreamFactState;
  scheduled: bigint;
  nominalNaiveSeconds: bigint;
  claimed: bigint;
  settled: bigint;
  refunded: bigint;
  funded: bigint;
  toppedUp: bigint;
  upcoming: bigint;
  unclaimed: bigint;
  pausesMs: number;
  cancelled: number;
  rateChanges: number;
  pausedAtEnd: boolean;
}

interface Aggregated {
  token: string;
  headcount: number;
  fundedLifetime: bigint;
  claimedLifetime: bigint;
  settledLifetime: bigint;
  refundedLifetime: bigint;
  remaining: bigint;
  upcoming: bigint;
  rateSum: bigint;
  rates: bigint[];
  funded: bigint;
  claimed: bigint;
  settled: bigint;
  refunded: bigint;
  scheduled: bigint;
  nominalNaiveRateSeconds: bigint;
  unclaimed: bigint;
  pausesMs: number;
  cancelled: number;
  toppedUp: bigint;
  rateChanges: number;
  pausedAtEnd: number;
}

function aggregateFor(rows: StreamAccumulator[]): Map<string, Aggregated> {
  const byToken = new Map<string, Aggregated>();
  for (const row of rows) {
    const state = row.state;
    let agg = byToken.get(state.token);
    if (!agg) {
      agg = {
        token: state.token,
        headcount: 0,
        fundedLifetime: 0n,
        claimedLifetime: 0n,
        settledLifetime: 0n,
        refundedLifetime: 0n,
        remaining: 0n,
        upcoming: 0n,
        rateSum: 0n,
        rates: [],
        funded: 0n,
        claimed: 0n,
        settled: 0n,
        refunded: 0n,
        scheduled: 0n,
        nominalNaiveRateSeconds: 0n,
        unclaimed: 0n,
        pausesMs: 0,
        cancelled: 0,
        toppedUp: 0n,
        rateChanges: 0,
        pausedAtEnd: 0,
      };
      byToken.set(state.token, agg);
    }
    agg.headcount += 1;
    agg.fundedLifetime += state.deposit;
    agg.claimedLifetime += state.claimed;
    agg.settledLifetime += state.settled;
    agg.refundedLifetime += state.refunded;
    agg.remaining += factRemainingEscrow(state);
    agg.upcoming += row.upcoming;
    agg.rateSum += state.rate_per_second;
    agg.rates.push(state.rate_per_second);
    agg.funded += row.funded;
    agg.claimed += row.claimed;
    agg.settled += row.settled;
    agg.refunded += row.refunded;
    agg.scheduled += row.scheduled;
    agg.nominalNaiveRateSeconds += row.nominalNaiveSeconds;
    agg.unclaimed += row.unclaimed;
    agg.pausesMs += row.pausesMs;
    agg.cancelled += row.cancelled;
    agg.toppedUp += row.toppedUp;
    agg.rateChanges += row.rateChanges;
    if (row.pausedAtEnd) agg.pausedAtEnd += 1;
  }
  return byToken;
}

function totalsFor(agg: Aggregated): PayrollTokenTotals {
  const avg = agg.headcount > 0 ? agg.rateSum / BigInt(agg.headcount) : 0n;
  return {
    token: agg.token,
    headcount: agg.headcount,
    funded_lifetime: agg.fundedLifetime.toString(),
    claimed_lifetime: agg.claimedLifetime.toString(),
    settled_lifetime: agg.settledLifetime.toString(),
    refunded_lifetime: agg.refundedLifetime.toString(),
    remaining_liability: agg.remaining.toString(),
    upcoming_liability: agg.upcoming.toString(),
    avg_rate_per_second: avg.toString(),
    median_rate_per_second: exactMedianBigInt(agg.rates),
    funded_in_period: agg.funded.toString(),
    claimed_in_period: agg.claimed.toString(),
    settled_in_period: agg.settled.toString(),
    refunded_in_period: agg.refunded.toString(),
    scheduled_accrual_in_period: agg.scheduled.toString(),
    variance: (agg.scheduled - agg.claimed - agg.settled).toString(),
    unclaimed_at_end: agg.unclaimed.toString(),
    pauses_ms_in_period: agg.pausesMs,
    cancelled_in_period: agg.cancelled,
    topped_up_in_period: agg.toppedUp.toString(),
    rate_changes_in_period: agg.rateChanges,
  };
}

function validateId(value: string, label: string): string {
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(trimmed)) {
    throw new PayrollError("invalid_input", `${label} must be 1-64 characters of [A-Za-z0-9_.-]`);
  }
  return trimmed;
}

function validateSender(sender: string): string {
  const trimmed = sender.trim();
  if (trimmed === "" || trimmed.length > 128) {
    throw new PayrollError("invalid_input", "sender must be a non-empty string");
  }
  return trimmed;
}

function validatePeriod(fromMs: number, toMs: number): void {
  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 || toMs < 0) {
    throw new PayrollError("invalid_input", "from_ms and to_ms must be non-negative safe integers");
  }
  if (fromMs > toMs) throw new PayrollError("invalid_input", "from_ms must not exceed to_ms");
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const PAYROLL_RUN_CSV_COLUMNS = [
  "schema_version",
  "sender",
  "run_id",
  "from_ms",
  "to_ms",
  "as_of_ms",
  "token",
  "headcount",
  "funded_lifetime",
  "claimed_lifetime",
  "settled_lifetime",
  "refunded_lifetime",
  "remaining_liability",
  "upcoming_liability",
  "avg_rate_per_second",
  "median_rate_per_second",
  "funded_in_period",
  "claimed_in_period",
  "settled_in_period",
  "refunded_in_period",
  "scheduled_accrual_in_period",
  "variance",
  "unclaimed_at_end",
  "pauses_ms_in_period",
  "cancelled_in_period",
  "topped_up_in_period",
  "rate_changes_in_period",
] as const;

export class PayrollAnalytics {
  private readonly stmtRunById;
  private readonly stmtCentreById;

  constructor(
    private readonly db: Database.Database,
    private readonly facts: StreamFactStore,
    private readonly options: PayrollAnalyticsOptions = {},
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS payroll_runs (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_payroll_runs_sender ON payroll_runs(sender, id);
      CREATE TABLE IF NOT EXISTS payroll_cost_centres (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(sender, code)
      );
      CREATE INDEX IF NOT EXISTS idx_payroll_centres_sender ON payroll_cost_centres(sender, id);
      CREATE TABLE IF NOT EXISTS payroll_assignments (
        stream_id TEXT NOT NULL,
        effective_from_ms INTEGER NOT NULL,
        sender TEXT NOT NULL,
        run_id TEXT NOT NULL,
        cost_centre_id TEXT,
        assigned_at_ms INTEGER NOT NULL,
        PRIMARY KEY (stream_id, effective_from_ms)
      );
      CREATE INDEX IF NOT EXISTS idx_payroll_assignments_sender_run ON payroll_assignments(sender, run_id, effective_from_ms);
      CREATE INDEX IF NOT EXISTS idx_payroll_assignments_centre ON payroll_assignments(sender, cost_centre_id);
    `);
    this.stmtRunById = this.db.prepare("SELECT * FROM payroll_runs WHERE id = ?");
    this.stmtCentreById = this.db.prepare("SELECT * FROM payroll_cost_centres WHERE id = ?");
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  refresh(maxEvents = 10_000): { applied: number; last_seq: number } {
    return this.facts.refresh(maxEvents);
  }

  watermark(): FactWatermark {
    return this.facts.watermark();
  }

  private runRow(row: Record<string, unknown>): PayrollRun {
    return {
      id: String(row.id),
      sender: String(row.sender),
      name: String(row.name),
      description: row.description === null || row.description === undefined ? null : String(row.description),
      created_at_ms: Number(row.created_at_ms),
      updated_at_ms: Number(row.updated_at_ms),
    };
  }

  private centreRow(row: Record<string, unknown>): PayrollCostCentre {
    return {
      id: String(row.id),
      sender: String(row.sender),
      code: String(row.code),
      name: String(row.name),
      created_at_ms: Number(row.created_at_ms),
      updated_at_ms: Number(row.updated_at_ms),
    };
  }

  createRun(input: { sender: string; name: string; description?: string | null; id?: string }): PayrollRun {
    const sender = validateSender(input.sender);
    const name = input.name.trim();
    if (name === "" || name.length > 120) throw new PayrollError("invalid_input", "name must be 1-120 characters");
    const id = input.id ? validateId(input.id, "id") : `run_${randomBytes(8).toString("hex")}`;
    if (this.stmtRunById.get(id)) throw new PayrollError("duplicate", `pay run '${id}' already exists`);
    const at = this.now();
    const description = input.description ? input.description.trim().slice(0, 500) : null;
    this.db
      .prepare(
        `INSERT INTO payroll_runs (id, sender, name, description, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, sender, name, description, at, at);
    return { id, sender, name, description, created_at_ms: at, updated_at_ms: at };
  }

  listRuns(sender: string, options: { limit?: number; offset?: number } = {}): PayrollRun[] {
    const owner = validateSender(sender);
    const limit = Math.max(1, Math.min(MAX_PAYROLL_PAGE, Math.floor(options.limit ?? 50)));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const rows = this.db
      .prepare("SELECT * FROM payroll_runs WHERE sender = ? ORDER BY created_at_ms ASC, id ASC LIMIT ? OFFSET ?")
      .all(owner, limit, offset) as Array<Record<string, unknown>>;
    return rows.map((row) => this.runRow(row));
  }

  getRun(sender: string, runId: string): PayrollRun {
    const owner = validateSender(sender);
    const row = this.stmtRunById.get(runId) as Record<string, unknown> | undefined;
    if (!row || String(row.sender) !== owner) {
      throw new PayrollError("run_not_found", `pay run '${runId}' was not found for this sender`);
    }
    return this.runRow(row);
  }

  createCostCentre(input: { sender: string; code: string; name: string; id?: string }): PayrollCostCentre {
    const sender = validateSender(input.sender);
    const code = input.code.trim();
    if (code === "" || code.length > 40) throw new PayrollError("invalid_input", "code must be 1-40 characters");
    const name = input.name.trim();
    if (name === "" || name.length > 120) throw new PayrollError("invalid_input", "name must be 1-120 characters");
    const id = input.id ? validateId(input.id, "id") : `cc_${randomBytes(8).toString("hex")}`;
    if (this.stmtCentreById.get(id)) throw new PayrollError("duplicate", `cost centre '${id}' already exists`);
    const existing = this.db
      .prepare("SELECT id FROM payroll_cost_centres WHERE sender = ? AND code = ?")
      .get(sender, code) as { id: string } | undefined;
    if (existing) throw new PayrollError("duplicate", `cost centre code '${code}' already exists`);
    const at = this.now();
    this.db
      .prepare(
        `INSERT INTO payroll_cost_centres (id, sender, code, name, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, sender, code, name, at, at);
    return { id, sender, code, name, created_at_ms: at, updated_at_ms: at };
  }

  listCostCentres(sender: string, options: { limit?: number; offset?: number } = {}): PayrollCostCentre[] {
    const owner = validateSender(sender);
    const limit = Math.max(1, Math.min(MAX_PAYROLL_PAGE, Math.floor(options.limit ?? 50)));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const rows = this.db
      .prepare("SELECT * FROM payroll_cost_centres WHERE sender = ? ORDER BY code ASC, id ASC LIMIT ? OFFSET ?")
      .all(owner, limit, offset) as Array<Record<string, unknown>>;
    return rows.map((row) => this.centreRow(row));
  }

  getCostCentre(sender: string, centreId: string): PayrollCostCentre {
    const owner = validateSender(sender);
    const row = this.stmtCentreById.get(centreId) as Record<string, unknown> | undefined;
    if (!row || String(row.sender) !== owner) {
      throw new PayrollError("centre_not_found", `cost centre '${centreId}' was not found for this sender`);
    }
    return this.centreRow(row);
  }

  /**
   * Record a mapping effective from `effectiveFromMs`. Historical rows stay in
   * place, so repricing/restating earlier periods is explicit and auditable.
   */
  assignStream(input: {
    sender: string;
    streamId: string;
    runId: string;
    costCentreId?: string | null;
    effectiveFromMs: number;
  }): PayrollAssignment {
    const sender = validateSender(input.sender);
    const streamId = input.streamId.trim();
    if (!/^\d+$/.test(streamId)) throw new PayrollError("invalid_input", "stream_id must be an unsigned integer");
    if (!Number.isSafeInteger(input.effectiveFromMs) || input.effectiveFromMs < 0) {
      throw new PayrollError("invalid_input", "effective_from_ms must be a non-negative safe integer");
    }
    this.refresh();
    const state = this.facts.getState(streamId);
    if (!state) throw new PayrollError("stream_not_found", `stream '${streamId}' is not in the indexed journal`);
    if (state.sender !== sender) {
      throw new PayrollError("stream_not_owned", `stream '${streamId}' does not belong to sender ${sender}`);
    }
    const run = this.getRun(sender, input.runId);
    const costCentreId = input.costCentreId ? input.costCentreId.trim() : null;
    if (costCentreId !== null) this.getCostCentre(sender, costCentreId);
    const at = this.now();
    this.db
      .prepare(
        `INSERT INTO payroll_assignments
         (stream_id, effective_from_ms, sender, run_id, cost_centre_id, assigned_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(stream_id, effective_from_ms) DO UPDATE SET
           sender = excluded.sender, run_id = excluded.run_id,
           cost_centre_id = excluded.cost_centre_id, assigned_at_ms = excluded.assigned_at_ms`,
      )
      .run(streamId, input.effectiveFromMs, sender, run.id, costCentreId, at);
    return {
      stream_id: streamId,
      sender,
      run_id: run.id,
      cost_centre_id: costCentreId,
      effective_from_ms: input.effectiveFromMs,
      assigned_at_ms: at,
    };
  }

  listAssignments(
    sender: string,
    filter: { streamId?: string; runId?: string; costCentreId?: string; limit?: number; offset?: number } = {},
  ): PayrollAssignment[] {
    const owner = validateSender(sender);
    const clauses = ["sender = ?"];
    const params: unknown[] = [owner];
    if (filter.streamId) {
      clauses.push("stream_id = ?");
      params.push(filter.streamId);
    }
    if (filter.runId) {
      clauses.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter.costCentreId) {
      clauses.push("cost_centre_id = ?");
      params.push(filter.costCentreId);
    }
    const limit = Math.max(1, Math.min(MAX_PAYROLL_PAGE, Math.floor(filter.limit ?? 100)));
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    const rows = this.db
      .prepare(
        `SELECT * FROM payroll_assignments WHERE ${clauses.join(" AND ")}
         ORDER BY effective_from_ms ASC, stream_id ASC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      stream_id: String(row.stream_id),
      sender: String(row.sender),
      run_id: String(row.run_id),
      cost_centre_id: row.cost_centre_id === null || row.cost_centre_id === undefined ? null : String(row.cost_centre_id),
      effective_from_ms: Number(row.effective_from_ms),
      assigned_at_ms: Number(row.assigned_at_ms),
    }));
  }

  /**
   * Latest assignment per stream at `atMs`. Uses indexed equality lookups on
   * the assignment table; a large file never triggers a scan of unrelated
   * senders' rows.
   */
  private assignmentsAt(
    sender: string,
    atMs: number,
    filter: { runId?: string; costCentreId?: string } = {},
  ): Array<{ stream_id: string; run_id: string; cost_centre_id: string | null }> {
    const clauses = [
      "a.sender = @sender",
      "a.effective_from_ms <= @atMs",
      `a.effective_from_ms = (
         SELECT MAX(b.effective_from_ms) FROM payroll_assignments b
         WHERE b.stream_id = a.stream_id AND b.effective_from_ms <= @atMs
       )`,
    ];
    const params: Record<string, unknown> = { sender, atMs };
    if (filter.runId) {
      clauses.push("a.run_id = @runId");
      params.runId = filter.runId;
    }
    if (filter.costCentreId) {
      clauses.push("a.cost_centre_id = @costCentreId");
      params.costCentreId = filter.costCentreId;
    }
    return this.db
      .prepare(
        `SELECT a.stream_id, a.run_id, a.cost_centre_id
         FROM payroll_assignments a
         WHERE ${clauses.join(" AND ")}
         ORDER BY a.stream_id ASC
         LIMIT @limit`,
      )
      .all({ ...params, limit: MAX_PAYROLL_STREAMS_PER_QUERY }) as Array<{
      stream_id: string;
      run_id: string;
      cost_centre_id: string | null;
    }>;
  }

  private pauseOverlapMs(state: StreamFactState, fromMs: number, toMs: number): number {
    let total = 0;
    for (const pause of state.pauses) {
      const start = Math.max(fromMs, pause.paused_at_ms);
      const end = Math.min(toMs, pause.resumed_at_ms ?? toMs);
      if (end > start) total += end - start;
    }
    return total;
  }

  private accumulateStream(
    state: StreamFactState,
    fromMs: number,
    toMs: number,
  ): StreamAccumulator {
    const events = this.facts.listEvents(state.stream_id, fromMs, toMs);
    let claimed = 0n;
    let settled = 0n;
    let refunded = 0n;
    let funded = 0n;
    let toppedUp = 0n;
    let cancelled = 0;
    let rateChanges = 0;
    for (const event of events) {
      const amount = BigInt(event.amount || "0");
      switch (event.name) {
        case "stream_created":
          funded += amount;
          break;
        case "stream_topped_up":
          funded += amount;
          toppedUp += amount;
          break;
        case "withdrawn":
          claimed += amount;
          break;
        case "stream_cancelled": {
          const recipientAmount = BigInt(String(event.extra["recipient_amount"] ?? event.amount ?? "0"));
          const senderAmount = BigInt(String(event.extra["sender_amount"] ?? "0"));
          settled += recipientAmount;
          refunded += senderAmount;
          cancelled += 1;
          break;
        }
        case "rate_change_accepted":
          rateChanges += 1;
          if (amount > 0n) funded += amount;
          else if (amount < 0n) refunded += -amount;
          break;
        default:
          break;
      }
    }

    const effectiveStart = Math.max(fromMs, state.created_ms);
    const effectiveEnd =
      state.terminal_ms !== null ? Math.min(toMs, state.terminal_ms) : toMs;
    const activeMs = Math.max(0, effectiveEnd - effectiveStart);
    // Nominal reference projection only: rate × wall time, with no schedule.
    const nominalNaiveSeconds = BigInt(Math.floor(activeMs / 1000));
    const scheduled = factAccrualInRange(state, fromMs, toMs);
    // Upcoming liability measured from period end (or now if the period is in
    // the future, so a forecast for a future window does not double count).
    const asOfForLiability = Math.min(toMs, Math.max(fromMs, this.now()));
    return {
      state,
      scheduled,
      nominalNaiveSeconds,
      claimed,
      settled,
      refunded,
      funded,
      toppedUp,
      upcoming: factUpcomingLiability(state, asOfForLiability),
      unclaimed: factUnclaimed(state, toMs),
      pausesMs: this.pauseOverlapMs(state, fromMs, toMs),
      cancelled,
      rateChanges,
      pausedAtEnd: state.status === "paused",
    };
  }

  private collectStreams(
    sender: string,
    fromMs: number,
    toMs: number,
    filter: { runId?: string; costCentreId?: string } = {},
  ): Array<{ assignment: { stream_id: string; run_id: string; cost_centre_id: string | null }; row: StreamAccumulator }> {
    const assignments = this.assignmentsAt(sender, toMs, filter);
    const collected: Array<{
      assignment: { stream_id: string; run_id: string; cost_centre_id: string | null };
      row: StreamAccumulator;
    }> = [];
    for (const assignment of assignments) {
      const state = this.facts.getState(assignment.stream_id);
      if (!state) continue;
      if (state.created_ms > toMs) continue;
      if (state.terminal_ms !== null && state.terminal_ms < fromMs) continue;
      collected.push({ assignment, row: this.accumulateStream(state, fromMs, toMs) });
    }
    return collected;
  }

  runSummary(input: PayrollPeriodInput & { runId: string; token?: string }): PayrollRunSummary {
    const sender = validateSender(input.sender);
    validatePeriod(input.fromMs, input.toMs);
    this.refresh();
    const run = this.getRun(sender, input.runId);
    const collected = this.collectStreams(sender, input.fromMs, input.toMs, { runId: run.id });
    const rows = input.token ? collected.filter((entry) => entry.row.state.token === input.token) : collected;
    const byToken = aggregateFor(rows.map((entry) => entry.row));
    const tokens = [...byToken.values()]
      .map((agg) => totalsFor(agg))
      .sort((a, b) => (a.token < b.token ? -1 : a.token > b.token ? 1 : 0));
    return {
      schema_version: PAYROLL_SCHEMA_VERSION,
      sender,
      run_id: run.id,
      run_name: run.name,
      from_ms: input.fromMs,
      to_ms: input.toMs,
      as_of_ms: input.toMs,
      assignment_rule: "effective_at_period_end",
      tokens,
      watermark: this.watermark(),
    };
  }

  centreBreakdown(
    input: PayrollPeriodInput & { runId?: string; costCentreId?: string; token?: string },
  ): PayrollCentresReport {
    const sender = validateSender(input.sender);
    validatePeriod(input.fromMs, input.toMs);
    this.refresh();
    const filter: { runId?: string; costCentreId?: string } = {};
    if (input.runId) filter.runId = this.getRun(sender, input.runId).id;
    let centreNames = new Map<string, { code: string; name: string }>();
    if (input.costCentreId) {
      const centre = this.getCostCentre(sender, input.costCentreId);
      filter.costCentreId = centre.id;
      centreNames = new Map([[centre.id, { code: centre.code, name: centre.name }]]);
    } else {
      for (const centre of this.listCostCentres(sender, { limit: MAX_PAYROLL_PAGE })) {
        centreNames.set(centre.id, { code: centre.code, name: centre.name });
      }
    }
    const collected = this.collectStreams(sender, input.fromMs, input.toMs, filter);
    const grouped = new Map<string, StreamAccumulator[]>();
    for (const entry of collected) {
      if (input.token && entry.row.state.token !== input.token) continue;
      const key = entry.assignment.cost_centre_id ?? "__unassigned__";
      const bucket = grouped.get(key);
      if (bucket) bucket.push(entry.row);
      else grouped.set(key, [entry.row]);
    }
    const centres: PayrollCentreRow[] = [];
    for (const [key, rows] of grouped.entries()) {
      const centreId = key === "__unassigned__" ? null : key;
      const info = centreId ? centreNames.get(centreId) ?? null : null;
      const byToken = aggregateFor(rows);
      for (const agg of byToken.values()) {
        centres.push({
          cost_centre_id: centreId,
          code: info?.code ?? null,
          name: info?.name ?? null,
          ...totalsFor(agg),
        });
      }
    }
    centres.sort((a, b) => {
      const ac = a.cost_centre_id ?? "";
      const bc = b.cost_centre_id ?? "";
      if (ac !== bc) return ac < bc ? -1 : 1;
      return a.token < b.token ? -1 : a.token > b.token ? 1 : 0;
    });
    return {
      schema_version: PAYROLL_SCHEMA_VERSION,
      sender,
      run_id: input.runId ?? null,
      from_ms: input.fromMs,
      to_ms: input.toMs,
      as_of_ms: input.toMs,
      assignment_rule: "effective_at_period_end",
      centres,
      watermark: this.watermark(),
    };
  }

  forecastVsActual(input: PayrollPeriodInput & { runId: string }): PayrollForecastVsActual {
    const sender = validateSender(input.sender);
    validatePeriod(input.fromMs, input.toMs);
    this.refresh();
    const run = this.getRun(sender, input.runId);
    const collected = this.collectStreams(sender, input.fromMs, input.toMs, { runId: run.id });
    const byToken = aggregateFor(collected.map((entry) => entry.row));
    const tokens: PayrollVarianceRow[] = [...byToken.values()]
      .map((agg) => {
        // Nominal reference projection only: current rate × wall time for each
        // stream. The scheduled figure above is the one that integrates the
        // piecewise schedule and honours pauses/cancellations.
        let nominalProjection = 0n;
        for (const entry of collected) {
          if (entry.row.state.token !== agg.token) continue;
          nominalProjection += entry.row.state.rate_per_second * BigInt(Math.floor((input.toMs - input.fromMs) / 1000));
        }
        return {
          token: agg.token,
          scheduled_accrual: agg.scheduled.toString(),
          nominal_naive_projection: nominalProjection.toString(),
          claimed: agg.claimed.toString(),
          settled: agg.settled.toString(),
          refunded: agg.refunded.toString(),
          variance: (agg.scheduled - agg.claimed - agg.settled).toString(),
          unclaimed_accrued_at_end: agg.unclaimed.toString(),
          explanation: {
            pauses_ms: agg.pausesMs,
            cancelled_streams: agg.cancelled,
            topped_up: agg.toppedUp.toString(),
            rate_changes: agg.rateChanges,
            paused_streams_at_end: agg.pausedAtEnd,
          },
        };
      })
      .sort((a, b) => (a.token < b.token ? -1 : a.token > b.token ? 1 : 0));
    return {
      schema_version: PAYROLL_SCHEMA_VERSION,
      sender,
      run_id: run.id,
      from_ms: input.fromMs,
      to_ms: input.toMs,
      as_of_ms: input.toMs,
      assignment_rule: "effective_at_period_end",
      tokens,
      watermark: this.watermark(),
    };
  }

  runSummaryCsv(summary: PayrollRunSummary): string {
    const lines = [PAYROLL_RUN_CSV_COLUMNS.join(",")];
    for (const row of summary.tokens) {
      const record: Record<string, unknown> = {
        schema_version: PAYROLL_EXPORT_SCHEMA,
        sender: summary.sender,
        run_id: summary.run_id,
        from_ms: summary.from_ms,
        to_ms: summary.to_ms,
        as_of_ms: summary.as_of_ms,
        ...row,
      };
      lines.push(PAYROLL_RUN_CSV_COLUMNS.map((column) => csvCell(record[column])).join(","));
    }
    return `${lines.join("\n")}\n`;
  }

  /** Same content as runSummaryCsv with a stable JSON envelope. */
  runSummaryExport(summary: PayrollRunSummary): Record<string, unknown> {
    return {
      schema_version: PAYROLL_EXPORT_SCHEMA,
      sender: summary.sender,
      run_id: summary.run_id,
      run_name: summary.run_name,
      from_ms: summary.from_ms,
      to_ms: summary.to_ms,
      as_of_ms: summary.as_of_ms,
      assignment_rule: summary.assignment_rule,
      tokens: summary.tokens,
      watermark: summary.watermark,
    };
  }
}

