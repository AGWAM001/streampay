/**
 * Durable health scores, alert rules, and cooldown state (issue #825).
 *
 * Scores are recomputed from the folded journal facts at a chain-time instant
 * (`as_of_ms` = the event time of the last folded journal row), so a rebuild
 * after a reorg or a fresh database produces the same scores. Alert cooldowns
 * and dedupe state live in SQLite, not in memory, so an indexer restart does
 * not re-page an already-notified incident.
 */
import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { sanitizeAddress } from "../privacy.js";
import type { StreamFactStore } from "../facts/stream-facts.js";
import type { WebhookStore } from "../webhooks/store.js";
import {
  DEFAULT_HEALTH_SCORING,
  HEALTH_ALERT_EVENT_NAME,
  HEALTH_BANDS,
  HEALTH_SCHEMA_VERSION,
  scoreStream,
  type HealthBand,
  type HealthFactor,
  type HealthScoringConfig,
  type StreamHealthScore,
} from "./scoring.js";

export const HEALTH_ALERT_METRICS = ["score", "runway_days", "unclaimed_ratio_bps", "unclaimed_amount"] as const;
export type HealthAlertMetric = (typeof HEALTH_ALERT_METRICS)[number];
export const HEALTH_ALERT_OPERATORS = ["lt", "lte", "gt", "gte"] as const;
export type HealthAlertOperator = (typeof HEALTH_ALERT_OPERATORS)[number];
export const HEALTH_SEVERITIES = ["info", "warning", "critical"] as const;
export type HealthSeverity = (typeof HEALTH_SEVERITIES)[number];

export const DEFAULT_HEALTH_COOLDOWN_MS = 6 * 60 * 60 * 1000;
export const MAX_HEALTH_PAGE = 200;
export const MAX_HEALTH_SCAN = 10_000;

export class HealthRuleError extends Error {
  constructor(
    readonly code: "invalid_rule" | "rule_not_found",
    message: string,
  ) {
    super(message);
  }
}

export interface HealthAlertRule {
  id: string;
  tenant_id: string;
  sender: string;
  name: string;
  metric: HealthAlertMetric;
  operator: HealthAlertOperator;
  threshold: string;
  severity: HealthSeverity;
  cooldown_ms: number;
  enabled: boolean;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface HealthAlertState {
  rule_id: string;
  stream_id: string;
  active: boolean;
  last_fired_ms: number | null;
  last_as_of_ledger: number | null;
  last_event_at_ms: number | null;
}

export interface HealthWatermark {
  as_of_ms: number;
  as_of_ledger: number;
  computed_ms: number;
  last_seq: number;
  streams_scored: number;
}

export interface HealthScoreFilter {
  sender?: string;
  recipient?: string;
  token?: string;
  band?: HealthBand;
  endingWithinDays?: number;
  unclaimedAbove?: string;
  limit?: number;
  offset?: number;
}

export interface HealthScorePage {
  schema_version: string;
  scores: StreamHealthScore[];
  total: number;
  limit: number;
  offset: number;
  filters: {
    sender: string | null;
    recipient: string | null;
    token: string | null;
    band: string | null;
    ending_within_days: number | null;
    unclaimed_above: string | null;
  };
  watermark: HealthWatermark;
}

export interface HealthAddressRollupRow {
  token: string;
  streams: number;
  avg_score: string;
  min_score: number;
  max_score: number;
  healthy: number;
  watch: number;
  at_risk: number;
}

export interface HealthAddressRollup {
  schema_version: string;
  address: string;
  role: "sender" | "recipient";
  rollups: HealthAddressRollupRow[];
  streams: StreamHealthScore[];
  total_streams: number;
  limit: number;
  offset: number;
  watermark: HealthWatermark;
}

export interface HealthRecomputeResult {
  streams_scored: number;
  as_of_ms: number;
  as_of_ledger: number;
  alerts_fired: number;
  alerts_resolved: number;
  watermark: HealthWatermark;
}

export interface HealthServiceOptions {
  now?: () => number;
  scoring?: Partial<HealthScoringConfig>;
}

interface RuleRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  sender: string;
  name: string;
  metric: string;
  operator: string;
  threshold: string;
  severity: string;
  cooldown_ms: number;
  enabled: number;
  created_at_ms: number;
  updated_at_ms: number;
}

interface ScoreRow extends Record<string, unknown> {
  stream_id: string;
  sender: string;
  recipient: string;
  token: string;
  score: number;
  band: string;
  factors_json: string;
  as_of_ms: number;
  as_of_ledger: number;
  input_hash: string;
  computed_ms: number;
  status: string;
  deposit: string;
  unclaimed: string;
  remaining_escrow: string;
  runway_seconds: number;
  ends_at_ms: number;
}

function parseThreshold(metric: HealthAlertMetric, raw: string): string {
  const value = raw.trim();
  if (metric === "unclaimed_amount") {
    if (!/^\d+$/.test(value)) throw new HealthRuleError("invalid_rule", "threshold for unclaimed_amount must be an unsigned integer string");
    return BigInt(value).toString();
  }
  if (metric === "unclaimed_ratio_bps") {
    if (!/^\d+$/.test(value) || Number(value) > 10_000) {
      throw new HealthRuleError("invalid_rule", "threshold for unclaimed_ratio_bps must be an integer between 0 and 10000");
    }
    return String(Number(value));
  }
  if (!/^\d+(?:\.\d+)?$/.test(value)) {
    throw new HealthRuleError("invalid_rule", `threshold for ${metric} must be a non-negative number`);
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) throw new HealthRuleError("invalid_rule", `threshold for ${metric} must be finite`);
  if (metric === "score" && numeric > 100) throw new HealthRuleError("invalid_rule", "threshold for score must be at most 100");
  return String(numeric);
}

function compareNumber(actual: number, operator: HealthAlertOperator, threshold: number): boolean {
  switch (operator) {
    case "lt":
      return actual < threshold;
    case "lte":
      return actual <= threshold;
    case "gt":
      return actual > threshold;
    case "gte":
      return actual >= threshold;
  }
}

function compareBigInt(actual: bigint, operator: HealthAlertOperator, threshold: bigint): boolean {
  switch (operator) {
    case "lt":
      return actual < threshold;
    case "lte":
      return actual <= threshold;
    case "gt":
      return actual > threshold;
    case "gte":
      return actual >= threshold;
  }
}

export function evaluateHealthRule(rule: HealthAlertRule, score: StreamHealthScore): boolean {
  const unclaimed = BigInt(score.unclaimed || "0");
  const deposit = BigInt(score.deposit || "0");
  switch (rule.metric) {
    case "score":
      return compareNumber(score.score, rule.operator, Number(rule.threshold));
    case "runway_days":
      return compareNumber(score.runway_seconds / 86_400, rule.operator, Number(rule.threshold));
    case "unclaimed_ratio_bps": {
      const ratioBps = deposit > 0n ? Number((unclaimed * 10_000n) / deposit) : 0;
      return compareNumber(ratioBps, rule.operator, Number(rule.threshold));
    }
    case "unclaimed_amount":
      return compareBigInt(unclaimed, rule.operator, BigInt(rule.threshold));
  }
}

export class HealthService {
  readonly scoring: HealthScoringConfig;
  private readonly now: () => number;
  private readonly insertScore;
  private readonly insertRule;
  private readonly selectRuleById;

  constructor(
    private readonly db: Database.Database,
    private readonly facts: StreamFactStore,
    private readonly webhooks: WebhookStore | null,
    options: HealthServiceOptions = {},
  ) {
    this.scoring = { ...DEFAULT_HEALTH_SCORING, ...(options.scoring ?? {}) };
    this.now = options.now ?? (() => Date.now());
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS health_scores (
        stream_id TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        token TEXT NOT NULL,
        score INTEGER NOT NULL,
        band TEXT NOT NULL,
        factors_json TEXT NOT NULL,
        as_of_ms INTEGER NOT NULL,
        as_of_ledger INTEGER NOT NULL,
        input_hash TEXT NOT NULL,
        computed_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        deposit TEXT NOT NULL,
        unclaimed TEXT NOT NULL,
        remaining_escrow TEXT NOT NULL,
        runway_seconds INTEGER NOT NULL,
        ends_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_health_scores_sender ON health_scores(sender, stream_id);
      CREATE INDEX IF NOT EXISTS idx_health_scores_recipient ON health_scores(recipient, stream_id);
      CREATE INDEX IF NOT EXISTS idx_health_scores_band ON health_scores(band, score);
      CREATE INDEX IF NOT EXISTS idx_health_scores_ends ON health_scores(ends_at_ms);
      CREATE INDEX IF NOT EXISTS idx_health_scores_token ON health_scores(token, band);
      CREATE TABLE IF NOT EXISTS health_alert_rules (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        name TEXT NOT NULL,
        metric TEXT NOT NULL,
        operator TEXT NOT NULL,
        threshold TEXT NOT NULL,
        severity TEXT NOT NULL,
        cooldown_ms INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_health_rules_sender ON health_alert_rules(sender, id);
      CREATE TABLE IF NOT EXISTS health_alert_state (
        rule_id TEXT NOT NULL,
        stream_id TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        last_fired_ms INTEGER,
        last_as_of_ledger INTEGER,
        last_event_at_ms INTEGER,
        PRIMARY KEY (rule_id, stream_id)
      );
      CREATE TABLE IF NOT EXISTS health_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.insertScore = this.db.prepare(
      `INSERT INTO health_scores
       (stream_id, sender, recipient, token, score, band, factors_json, as_of_ms, as_of_ledger,
        input_hash, computed_ms, status, deposit, unclaimed, remaining_escrow, runway_seconds, ends_at_ms)
       VALUES (@stream_id, @sender, @recipient, @token, @score, @band, @factors_json, @as_of_ms,
               @as_of_ledger, @input_hash, @computed_ms, @status, @deposit, @unclaimed,
               @remaining_escrow, @runway_seconds, @ends_at_ms)
       ON CONFLICT(stream_id) DO UPDATE SET
         sender=excluded.sender, recipient=excluded.recipient, token=excluded.token,
         score=excluded.score, band=excluded.band, factors_json=excluded.factors_json,
         as_of_ms=excluded.as_of_ms, as_of_ledger=excluded.as_of_ledger,
         input_hash=excluded.input_hash, computed_ms=excluded.computed_ms,
         status=excluded.status, deposit=excluded.deposit, unclaimed=excluded.unclaimed,
         remaining_escrow=excluded.remaining_escrow, runway_seconds=excluded.runway_seconds,
         ends_at_ms=excluded.ends_at_ms`,
    );
    this.insertRule = this.db.prepare(
      `INSERT INTO health_alert_rules
       (id, tenant_id, sender, name, metric, operator, threshold, severity, cooldown_ms, enabled, created_at_ms, updated_at_ms)
       VALUES (@id, @tenant_id, @sender, @name, @metric, @operator, @threshold, @severity, @cooldown_ms,
               @enabled, @created_at_ms, @updated_at_ms)`,
    );
    this.selectRuleById = this.db.prepare("SELECT * FROM health_alert_rules WHERE id = ?");
  }

  private meta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM health_meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  private setMeta(key: string, value: string | number): void {
    this.db
      .prepare("INSERT INTO health_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, String(value));
  }

  private ruleFromRow(row: RuleRow): HealthAlertRule {
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      sender: row.sender,
      name: row.name,
      metric: row.metric as HealthAlertMetric,
      operator: row.operator as HealthAlertOperator,
      threshold: row.threshold,
      severity: row.severity as HealthSeverity,
      cooldown_ms: Number(row.cooldown_ms),
      enabled: Boolean(row.enabled),
      created_at_ms: Number(row.created_at_ms),
      updated_at_ms: Number(row.updated_at_ms),
    };
  }

  private scoreFromRow(row: ScoreRow): StreamHealthScore {
    let factors: HealthFactor[] = [];
    try {
      const parsed = JSON.parse(row.factors_json) as HealthFactor[];
      if (Array.isArray(parsed)) factors = parsed;
    } catch {
      factors = [];
    }
    return {
      schema_version: HEALTH_SCHEMA_VERSION,
      stream_id: row.stream_id,
      sender: row.sender,
      recipient: row.recipient,
      token: row.token,
      score: Number(row.score),
      band: row.band as HealthBand,
      as_of_ms: Number(row.as_of_ms),
      as_of_ledger: Number(row.as_of_ledger),
      input_hash: row.input_hash,
      factors,
      status: row.status as StreamHealthScore["status"],
      deposit: row.deposit,
      unclaimed: row.unclaimed,
      remaining_escrow: row.remaining_escrow,
      runway_seconds: Number(row.runway_seconds),
      ends_at_ms: Number(row.ends_at_ms),
    };
  }

  watermark(): HealthWatermark {
    const streams = this.db.prepare("SELECT COUNT(*) AS n FROM health_scores").get() as { n: number };
    return {
      as_of_ms: Number(this.meta("as_of_ms") ?? 0),
      as_of_ledger: Number(this.meta("as_of_ledger") ?? 0),
      computed_ms: Number(this.meta("computed_ms") ?? 0),
      last_seq: Number(this.meta("last_seq") ?? 0),
      streams_scored: streams.n,
    };
  }

  /**
   * Recompute every stream score from the journal facts and evaluate threshold
   * alerts. `rebuild` replays the journal from zero first (used for backfills
   * and reorg recovery); a normal run folds only new rows.
   */
  recompute(options: { rebuild?: boolean; asOfMs?: number } = {}): HealthRecomputeResult {
    if (options.rebuild) this.facts.rebuild();
    else this.facts.refresh();
    const factsWatermark = this.facts.watermark();
    const asOfMs = options.asOfMs ?? factsWatermark.last_event_ms;
    const asOfLedger = factsWatermark.last_ledger;
    const nowMs = this.now();
    const states = this.facts.listStates({ limit: MAX_HEALTH_SCAN });
    const scores: StreamHealthScore[] = [];
    const scoreByStream = new Map<string, StreamHealthScore>();

    this.db.transaction(() => {
      for (const state of states) {
        const events = this.facts.listEvents(state.stream_id, undefined, asOfMs);
        let rateChanges = 0;
        let topUps = 0;
        for (const event of events) {
          if (event.name === "rate_change_accepted") rateChanges += 1;
          else if (event.name === "stream_topped_up") topUps += 1;
        }
        const score = scoreStream({
          state,
          asOfMs,
          asOfLedger,
          rateChanges,
          topUps,
          config: this.scoring,
        });
        scores.push(score);
        scoreByStream.set(score.stream_id, score);
        this.insertScore.run({
          stream_id: score.stream_id,
          sender: score.sender,
          recipient: score.recipient,
          token: score.token,
          score: score.score,
          band: score.band,
          factors_json: JSON.stringify(score.factors),
          as_of_ms: score.as_of_ms,
          as_of_ledger: score.as_of_ledger,
          input_hash: score.input_hash,
          computed_ms: nowMs,
          status: score.status,
          deposit: score.deposit,
          unclaimed: score.unclaimed,
          remaining_escrow: score.remaining_escrow,
          runway_seconds: score.runway_seconds,
          ends_at_ms: score.ends_at_ms,
        });
      }
      this.setMeta("as_of_ms", asOfMs);
      this.setMeta("as_of_ledger", asOfLedger);
      this.setMeta("computed_ms", nowMs);
      this.setMeta("last_seq", factsWatermark.last_seq);
    })();

    const { fired, resolved } = this.evaluateAlerts(scores, nowMs, asOfLedger);
    return {
      streams_scored: scores.length,
      as_of_ms: asOfMs,
      as_of_ledger: asOfLedger,
      alerts_fired: fired,
      alerts_resolved: resolved,
      watermark: this.watermark(),
    };
  }

  private allEnabledRules(): HealthAlertRule[] {
    const rows = this.db
      .prepare("SELECT * FROM health_alert_rules WHERE enabled = 1 ORDER BY id ASC")
      .all() as RuleRow[];
    return rows.map((row) => this.ruleFromRow(row));
  }

  private alertState(ruleId: string, streamId: string): {
    active: boolean;
    last_fired_ms: number | null;
  } | undefined {
    const row = this.db
      .prepare("SELECT active, last_fired_ms FROM health_alert_state WHERE rule_id = ? AND stream_id = ?")
      .get(ruleId, streamId) as { active: number; last_fired_ms: number | null } | undefined;
    return row ? { active: Boolean(row.active), last_fired_ms: row.last_fired_ms } : undefined;
  }

  private setAlertState(
    ruleId: string,
    streamId: string,
    active: boolean,
    lastFiredMs: number | null,
    asOfLedger: number,
    nowMs: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO health_alert_state (rule_id, stream_id, active, last_fired_ms, last_as_of_ledger, last_event_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(rule_id, stream_id) DO UPDATE SET
           active = excluded.active,
           last_fired_ms = COALESCE(excluded.last_fired_ms, health_alert_state.last_fired_ms),
           last_as_of_ledger = excluded.last_as_of_ledger,
           last_event_at_ms = excluded.last_event_at_ms`,
      )
      .run(ruleId, streamId, active ? 1 : 0, lastFiredMs, asOfLedger, nowMs);
  }

  private evaluateAlerts(
    scores: StreamHealthScore[],
    nowMs: number,
    asOfLedger: number,
  ): { fired: number; resolved: number } {
    let fired = 0;
    let resolved = 0;
    const rules = this.allEnabledRules();
    if (rules.length === 0) return { fired, resolved };
    const bySender = new Map<string, StreamHealthScore[]>();
    for (const score of scores) {
      const list = bySender.get(score.sender);
      if (list) list.push(score);
      else bySender.set(score.sender, [score]);
    }
    for (const rule of rules) {
      for (const score of bySender.get(rule.sender) ?? []) {
        const condition = evaluateHealthRule(rule, score);
        const previous = this.alertState(rule.id, score.stream_id);
        const wasActive = previous?.active ?? false;
        if (condition) {
          const cooldownElapsed =
            previous?.last_fired_ms == null || nowMs - previous.last_fired_ms >= rule.cooldown_ms;
          if (!wasActive || cooldownElapsed) {
            this.deliver(rule, score, "raised", nowMs);
            this.setAlertState(rule.id, score.stream_id, true, nowMs, asOfLedger, nowMs);
            fired += 1;
          } else if (previous) {
            // Cooldown: keep the incident active without paging again.
            this.db
              .prepare(
                "UPDATE health_alert_state SET last_as_of_ledger = ?, last_event_at_ms = ? WHERE rule_id = ? AND stream_id = ?",
              )
              .run(asOfLedger, nowMs, rule.id, score.stream_id);
          }
        } else if (wasActive) {
          this.deliver(rule, score, "resolved", nowMs);
          this.setAlertState(rule.id, score.stream_id, false, null, asOfLedger, nowMs);
          resolved += 1;
        }
      }
    }
    return { fired, resolved };
  }

  private deliver(rule: HealthAlertRule, score: StreamHealthScore, type: "raised" | "resolved", nowMs: number): void {
    if (!this.webhooks) return;
    const eventId = `hlth_${rule.id}_${score.stream_id}_${type}_${nowMs}`;
    const payload = {
      alert_id: eventId,
      type,
      rule_id: rule.id,
      rule_name: rule.name,
      severity: rule.severity,
      metric: rule.metric,
      operator: rule.operator,
      threshold: rule.threshold,
      stream_id: score.stream_id,
      sender: sanitizeAddress(score.sender),
      recipient: sanitizeAddress(score.recipient),
      token: score.token,
      score: score.score,
      band: score.band,
      as_of_ms: score.as_of_ms,
      as_of_ledger: score.as_of_ledger,
      factors: score.factors.map((item) => ({
        name: item.name,
        score: item.score,
        explanation: item.explanation,
      })),
      at_ms: nowMs,
    };
    try {
      this.webhooks.queueDeliveriesForEvent(
        {
          id: eventId,
          name: HEALTH_ALERT_EVENT_NAME,
          streamId: score.stream_id,
          ledgerClosedAt: new Date(nowMs).toISOString(),
          data: payload,
        },
        { tenantId: rule.tenant_id, dedupe: true },
      );
    } catch (error) {
      console.error("[health] alert delivery failed:", error);
    }
  }

  getScore(streamId: string): StreamHealthScore | undefined {
    const row = this.db.prepare("SELECT * FROM health_scores WHERE stream_id = ?").get(streamId) as
      | ScoreRow
      | undefined;
    return row ? this.scoreFromRow(row) : undefined;
  }

  listScores(filter: HealthScoreFilter = {}): HealthScorePage {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.sender) {
      clauses.push("sender = @sender");
      params.sender = filter.sender;
    }
    if (filter.recipient) {
      clauses.push("recipient = @recipient");
      params.recipient = filter.recipient;
    }
    if (filter.token) {
      clauses.push("token = @token");
      params.token = filter.token;
    }
    if (filter.band) {
      clauses.push("band = @band");
      params.band = filter.band;
    }
    const watermark = this.watermark();
    if (filter.endingWithinDays !== undefined) {
      const endMs = watermark.as_of_ms + filter.endingWithinDays * 86_400_000;
      clauses.push("status IN ('active', 'paused') AND ends_at_ms >= @asOf AND ends_at_ms <= @endingBefore");
      params.asOf = watermark.as_of_ms;
      params.endingBefore = endMs;
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM health_scores ${where} ORDER BY score ASC, stream_id ASC LIMIT @scan`)
      .all({ ...params, scan: MAX_HEALTH_SCAN }) as ScoreRow[];
    let scores = rows.map((row) => this.scoreFromRow(row));
    if (filter.unclaimedAbove !== undefined) {
      const threshold = BigInt(filter.unclaimedAbove);
      scores = scores.filter((score) => BigInt(score.unclaimed || "0") > threshold);
    }
    const total = scores.length;
    const limit = Math.max(1, Math.min(MAX_HEALTH_PAGE, Math.floor(filter.limit ?? 50)));
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    return {
      schema_version: HEALTH_SCHEMA_VERSION,
      scores: scores.slice(offset, offset + limit),
      total,
      limit,
      offset,
      filters: {
        sender: filter.sender ?? null,
        recipient: filter.recipient ?? null,
        token: filter.token ?? null,
        band: filter.band ?? null,
        ending_within_days: filter.endingWithinDays ?? null,
        unclaimed_above: filter.unclaimedAbove ?? null,
      },
      watermark,
    };
  }

  addressRollup(input: { address: string; role?: "sender" | "recipient"; token?: string; limit?: number; offset?: number }): HealthAddressRollup {
    const role = input.role ?? "sender";
    const column = role === "sender" ? "sender" : "recipient";
    const clauses = [`${column} = @address`];
    const params: Record<string, unknown> = { address: input.address, scan: MAX_HEALTH_SCAN };
    if (input.token) {
      clauses.push("token = @token");
      params.token = input.token;
    }
    const rows = this.db
      .prepare(`SELECT * FROM health_scores WHERE ${clauses.join(" AND ")} ORDER BY token ASC, score ASC, stream_id ASC LIMIT @scan`)
      .all(params) as ScoreRow[];
    const scores = rows.map((row) => this.scoreFromRow(row));
    const byToken = new Map<string, StreamHealthScore[]>();
    for (const score of scores) {
      const list = byToken.get(score.token);
      if (list) list.push(score);
      else byToken.set(score.token, [score]);
    }
    const rollups: HealthAddressRollupRow[] = [...byToken.entries()]
      .map(([token, list]) => {
        const sum = list.reduce((total, item) => total + item.score, 0);
        return {
          token,
          streams: list.length,
          avg_score: (sum / list.length).toFixed(2),
          min_score: Math.min(...list.map((item) => item.score)),
          max_score: Math.max(...list.map((item) => item.score)),
          healthy: list.filter((item) => item.band === "healthy").length,
          watch: list.filter((item) => item.band === "watch").length,
          at_risk: list.filter((item) => item.band === "at_risk").length,
        };
      })
      .sort((a, b) => (a.token < b.token ? -1 : a.token > b.token ? 1 : 0));
    const limit = Math.max(1, Math.min(MAX_HEALTH_PAGE, Math.floor(input.limit ?? 50)));
    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    return {
      schema_version: HEALTH_SCHEMA_VERSION,
      address: input.address,
      role,
      rollups,
      streams: scores.slice(offset, offset + limit),
      total_streams: scores.length,
      limit,
      offset,
      watermark: this.watermark(),
    };
  }

  createAlertRule(input: {
    tenantId?: string;
    sender: string;
    name: string;
    metric: string;
    operator: string;
    threshold: string | number;
    severity?: string;
    cooldownMs?: number;
    enabled?: boolean;
    id?: string;
  }): HealthAlertRule {
    const sender = input.sender.trim();
    if (sender === "" || sender.length > 128) throw new HealthRuleError("invalid_rule", "sender is required");
    const name = input.name.trim();
    if (name === "" || name.length > 120) throw new HealthRuleError("invalid_rule", "name must be 1-120 characters");
    if (!(HEALTH_ALERT_METRICS as readonly string[]).includes(input.metric)) {
      throw new HealthRuleError("invalid_rule", `metric must be one of ${HEALTH_ALERT_METRICS.join(", ")}`);
    }
    if (!(HEALTH_ALERT_OPERATORS as readonly string[]).includes(input.operator)) {
      throw new HealthRuleError("invalid_rule", `operator must be one of ${HEALTH_ALERT_OPERATORS.join(", ")}`);
    }
    const severity = input.severity ?? "warning";
    if (!(HEALTH_SEVERITIES as readonly string[]).includes(severity)) {
      throw new HealthRuleError("invalid_rule", `severity must be one of ${HEALTH_SEVERITIES.join(", ")}`);
    }
    const cooldownMs = Math.floor(input.cooldownMs ?? DEFAULT_HEALTH_COOLDOWN_MS);
    if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0) {
      throw new HealthRuleError("invalid_rule", "cooldown_ms must be a non-negative safe integer");
    }
    const metric = input.metric as HealthAlertMetric;
    const threshold = parseThreshold(metric, String(input.threshold));
    const id = input.id ? input.id.trim() : `hrl_${randomBytes(8).toString("hex")}`;
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) throw new HealthRuleError("invalid_rule", "id must be 1-64 characters of [A-Za-z0-9_.-]");
    if (this.selectRuleById.get(id)) throw new HealthRuleError("invalid_rule", `alert rule '${id}' already exists`);
    const tenantId = (input.tenantId ?? "default").trim() || "default";
    const enabled = input.enabled !== false;
    const at = this.now();
    this.insertRule.run({
      id,
      tenant_id: tenantId,
      sender,
      name,
      metric,
      operator: input.operator,
      threshold,
      severity,
      cooldown_ms: cooldownMs,
      enabled: enabled ? 1 : 0,
      created_at_ms: at,
      updated_at_ms: at,
    });
    return {
      id,
      tenant_id: tenantId,
      sender,
      name,
      metric,
      operator: input.operator as HealthAlertOperator,
      threshold,
      severity: severity as HealthSeverity,
      cooldown_ms: cooldownMs,
      enabled,
      created_at_ms: at,
      updated_at_ms: at,
    };
  }

  listAlertRules(sender: string, options: { limit?: number; offset?: number } = {}): HealthAlertRule[] {
    const limit = Math.max(1, Math.min(MAX_HEALTH_PAGE, Math.floor(options.limit ?? 50)));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const rows = this.db
      .prepare("SELECT * FROM health_alert_rules WHERE sender = ? ORDER BY created_at_ms ASC, id ASC LIMIT ? OFFSET ?")
      .all(sender, limit, offset) as RuleRow[];
    return rows.map((row) => this.ruleFromRow(row));
  }

  getAlertRule(id: string): HealthAlertRule | undefined {
    const row = this.selectRuleById.get(id) as RuleRow | undefined;
    return row ? this.ruleFromRow(row) : undefined;
  }

  setAlertRuleEnabled(sender: string, id: string, enabled: boolean): HealthAlertRule {
    const rule = this.getAlertRule(id);
    if (!rule || rule.sender !== sender) throw new HealthRuleError("rule_not_found", `alert rule '${id}' was not found`);
    const at = this.now();
    this.db
      .prepare("UPDATE health_alert_rules SET enabled = ?, updated_at_ms = ? WHERE id = ? AND sender = ?")
      .run(enabled ? 1 : 0, at, id, sender);
    return { ...rule, enabled, updated_at_ms: at };
  }

  deleteAlertRule(sender: string, id: string): void {
    const rule = this.getAlertRule(id);
    if (!rule || rule.sender !== sender) throw new HealthRuleError("rule_not_found", `alert rule '${id}' was not found`);
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM health_alert_rules WHERE id = ? AND sender = ?").run(id, sender);
      this.db.prepare("DELETE FROM health_alert_state WHERE rule_id = ?").run(id);
    })();
  }

  listAlertStates(ruleId?: string): HealthAlertState[] {
    const rows = (
      ruleId
        ? this.db.prepare("SELECT * FROM health_alert_state WHERE rule_id = ? ORDER BY stream_id ASC").all(ruleId)
        : this.db.prepare("SELECT * FROM health_alert_state ORDER BY rule_id ASC, stream_id ASC").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      rule_id: String(row.rule_id),
      stream_id: String(row.stream_id),
      active: Boolean(row.active),
      last_fired_ms: row.last_fired_ms === null || row.last_fired_ms === undefined ? null : Number(row.last_fired_ms),
      last_as_of_ledger:
        row.last_as_of_ledger === null || row.last_as_of_ledger === undefined ? null : Number(row.last_as_of_ledger),
      last_event_at_ms:
        row.last_event_at_ms === null || row.last_event_at_ms === undefined ? null : Number(row.last_event_at_ms),
    }));
  }
}

export { HEALTH_BANDS };
export type { HealthBand } from "./scoring.js";
