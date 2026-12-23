/**
 * Lag SLOs, multi-window burn-rate alerts, and the freshness contract (issue #828).
 *
 * Three latency SLIs are recorded on a fixed cadence:
 *
 * - `ingest`:   wall-clock age of the newest ingested ledger (ledger lag also
 *               counts when the RPC tip is ahead of the indexed ledger);
 * - `analytics`: the worst materialized-view staleness from the analytics
 *               watermarks;
 * - `webhook`:  the age of the oldest pending outbox/webhook delivery.
 *
 * A sample is *good* when its lag is at or below the surface's `staleAfterMs`.
 * The error ratio of a window is the share of bad samples in it; the burn rate
 * is that ratio divided by the error budget (`1 - objective`). A burn rate of
 * 1 means the budget is being spent at exactly the sustainable rate.
 *
 * Alerts go through the outbox (`slo_alert` journal events) so the normal
 * push/webhook path delivers them. They are deduplicated per (surface, rule)
 * with a cooldown and a resolved notification when the condition clears.
 * Samples recorded before a restart are dropped and burn alerts are suppressed
 * until catch-up completes (or the configured suppression window ends), so a
 * backfill never fires a false page.
 */
import type { OutboxStats } from "./outbox/types.js";

export type SloSurfaceName = "ingest" | "analytics" | "webhook";
export type ReadSurface = "rest" | "graphql";
export type AlertSeverity = "page" | "ticket";
export type AlertCause = "upstream_rpc" | "indexer_fault" | "alert_delivery" | "unknown";

export interface BurnRuleConfig {
  /** Stable rule id, e.g. `fast-burn`. */
  name: string;
  severity: AlertSeverity;
  /** Every window in this list must exceed `burnRate` for the rule to fire. */
  windowsMs: number[];
  burnRate: number;
}

export interface SloSurfaceConfig {
  /** Freshness objective in (0, 1); 0.99 means 99 % of samples must be good. */
  objective: number;
  /** Window over which the error budget is tracked. */
  windowMs: number;
  /** A sample with lag above this is bad. */
  staleAfterMs: number;
  rules: BurnRuleConfig[];
}

export interface SloConfig {
  enabled: boolean;
  sampleIntervalMs: number;
  /** SLI history kept in memory; older samples are dropped. */
  retentionMs: number;
  /** Minimum wait after a resolved alert before the same rule may fire again. */
  cooldownMs: number;
  /** Re-send interval while an alert stays firing (0 = never repeat). */
  repeatMs: number;
  /** Outbox pending age that raises the delivery-path meta-alert. */
  metaAlertOutboxLagMs: number;
  /** Restart/backfill suppression bound when catch-up never reports complete. */
  restartSuppressionMs: number;
  /** Maximum tolerated difference between ledger time and wall clock for staleness. */
  maxClockSkewMs: number;
  /** Read surfaces expose the ingestion freshness. */
  readSurfaceStaleAfterMs: number;
  surfaces: Record<SloSurfaceName, SloSurfaceConfig>;
}

export const SLO_ENV = {
  enabled: "SLO_ENABLED",
  sampleIntervalMs: "SLO_SAMPLE_INTERVAL_MS",
  retentionMs: "SLO_RETENTION_MS",
  cooldownMs: "SLO_ALERT_COOLDOWN_MS",
  repeatMs: "SLO_ALERT_REPEAT_MS",
  metaAlertOutboxLagMs: "SLO_META_ALERT_OUTBOX_LAG_MS",
  restartSuppressionMs: "SLO_RESTART_SUPPRESSION_MS",
  maxClockSkewMs: "SLO_MAX_CLOCK_SKEW_MS",
  readSurfaceStaleAfterMs: "SLO_READ_STALE_AFTER_MS",
  ingestStaleAfterMs: "SLO_INGEST_STALE_AFTER_MS",
  analyticsStaleAfterMs: "SLO_ANALYTICS_STALE_AFTER_MS",
  webhookStaleAfterMs: "SLO_WEBHOOK_STALE_AFTER_MS",
  fastWindowMs: "SLO_FAST_BURN_WINDOW_MS",
  fastLongWindowMs: "SLO_FAST_BURN_LONG_WINDOW_MS",
  fastBurnRate: "SLO_FAST_BURN_RATE",
  slowWindowMs: "SLO_SLOW_BURN_WINDOW_MS",
  slowLongWindowMs: "SLO_SLOW_BURN_LONG_WINDOW_MS",
  slowBurnRate: "SLO_SLOW_BURN_RATE",
  objective: "SLO_OBJECTIVE",
  maintenanceFromMs: "SLO_MAINTENANCE_FROM_MS",
  maintenanceUntilMs: "SLO_MAINTENANCE_UNTIL_MS",
} as const;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function surfaceConfig(
  objective: number,
  windowMs: number,
  staleAfterMs: number,
  fastWindowMs: number,
  fastLongWindowMs: number,
  fastBurn: number,
  slowWindowMs: number,
  slowLongWindowMs: number,
  slowBurn: number
): SloSurfaceConfig {
  return {
    objective,
    windowMs,
    staleAfterMs,
    rules: [
      { name: "fast-burn", severity: "page", windowsMs: [fastWindowMs, fastLongWindowMs], burnRate: fastBurn },
      { name: "slow-burn", severity: "ticket", windowsMs: [slowWindowMs, slowLongWindowMs], burnRate: slowBurn },
    ],
  };
}

export const DEFAULT_SLO_CONFIG: SloConfig = {
  enabled: true,
  sampleIntervalMs: 5_000,
  retentionMs: 2 * HOUR,
  cooldownMs: 15 * MINUTE,
  repeatMs: 60 * MINUTE,
  metaAlertOutboxLagMs: 5 * MINUTE,
  restartSuppressionMs: 30 * MINUTE,
  maxClockSkewMs: 30_000,
  readSurfaceStaleAfterMs: 30_000,
  surfaces: {
    ingest: surfaceConfig(0.99, HOUR, 30_000, 5 * MINUTE, HOUR, 14.4, 30 * MINUTE, HOUR, 6),
    analytics: surfaceConfig(0.99, HOUR, 30_000, 5 * MINUTE, HOUR, 14.4, 30 * MINUTE, HOUR, 6),
    webhook: surfaceConfig(0.99, HOUR, 60_000, 5 * MINUTE, HOUR, 14.4, 30 * MINUTE, HOUR, 6),
  },
};

type Env = Record<string, string | undefined>;

function envNumber(env: Env, name: string, def: number, opts: { min?: number; max?: number; integer?: boolean } = {}): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return def;
  const value = Number(raw);
  const integer = opts.integer ?? true;
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be ${integer ? "an integer" : "a number"} (got ${JSON.stringify(raw)})`);
  }
  if (opts.min !== undefined && value < opts.min) {
    throw new Error(`${name} must be >= ${opts.min} (got ${value})`);
  }
  if (opts.max !== undefined && value > opts.max) {
    throw new Error(`${name} must be <= ${opts.max} (got ${value})`);
  }
  return value;
}

function envBool(env: Env, name: string, def: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return def;
  const value = raw.trim().toLowerCase();
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new Error(`${name} must be 0, 1, true or false (got ${JSON.stringify(raw)})`);
}

export interface ParsedSloConfig {
  config: SloConfig;
  maintenanceWindow?: { fromMs: number; untilMs: number };
}

/** Parse env overrides; any invalid value throws so the process fails at startup. */
export function parseSloConfig(env: Env = process.env): ParsedSloConfig {
  const defaults = DEFAULT_SLO_CONFIG;
  const objective = envNumber(env, SLO_ENV.objective, defaults.surfaces.ingest.objective, { min: 0.5, max: 0.9999, integer: false });
  const fastWindowMs = envNumber(env, SLO_ENV.fastWindowMs, 5 * MINUTE, { min: 1_000 });
  const fastLongWindowMs = envNumber(env, SLO_ENV.fastLongWindowMs, HOUR, { min: 1_000 });
  const slowWindowMs = envNumber(env, SLO_ENV.slowWindowMs, 30 * MINUTE, { min: 1_000 });
  const slowLongWindowMs = envNumber(env, SLO_ENV.slowLongWindowMs, HOUR, { min: 1_000 });
  const fastBurn = envNumber(env, SLO_ENV.fastBurnRate, 14.4, { min: 0.1, integer: false });
  const slowBurn = envNumber(env, SLO_ENV.slowBurnRate, 6, { min: 0.1, integer: false });
  const ingestStale = envNumber(env, SLO_ENV.ingestStaleAfterMs, defaults.surfaces.ingest.staleAfterMs, { min: 1 });
  const analyticsStale = envNumber(env, SLO_ENV.analyticsStaleAfterMs, defaults.surfaces.analytics.staleAfterMs, { min: 1 });
  const webhookStale = envNumber(env, SLO_ENV.webhookStaleAfterMs, defaults.surfaces.webhook.staleAfterMs, { min: 1 });

  const config: SloConfig = {
    enabled: envBool(env, SLO_ENV.enabled, defaults.enabled),
    sampleIntervalMs: envNumber(env, SLO_ENV.sampleIntervalMs, defaults.sampleIntervalMs, { min: 100 }),
    retentionMs: envNumber(env, SLO_ENV.retentionMs, defaults.retentionMs, { min: 60_000 }),
    cooldownMs: envNumber(env, SLO_ENV.cooldownMs, defaults.cooldownMs, { min: 0 }),
    repeatMs: envNumber(env, SLO_ENV.repeatMs, defaults.repeatMs, { min: 0 }),
    metaAlertOutboxLagMs: envNumber(env, SLO_ENV.metaAlertOutboxLagMs, defaults.metaAlertOutboxLagMs, { min: 1 }),
    restartSuppressionMs: envNumber(env, SLO_ENV.restartSuppressionMs, defaults.restartSuppressionMs, { min: 0 }),
    maxClockSkewMs: envNumber(env, SLO_ENV.maxClockSkewMs, defaults.maxClockSkewMs, { min: 0 }),
    readSurfaceStaleAfterMs: envNumber(env, SLO_ENV.readSurfaceStaleAfterMs, defaults.readSurfaceStaleAfterMs, { min: 1 }),
    surfaces: {
      ingest: surfaceConfig(objective, HOUR, ingestStale, fastWindowMs, fastLongWindowMs, fastBurn, slowWindowMs, slowLongWindowMs, slowBurn),
      analytics: surfaceConfig(objective, HOUR, analyticsStale, fastWindowMs, fastLongWindowMs, fastBurn, slowWindowMs, slowLongWindowMs, slowBurn),
      webhook: surfaceConfig(objective, HOUR, webhookStale, fastWindowMs, fastLongWindowMs, fastBurn, slowWindowMs, slowLongWindowMs, slowBurn),
    },
  };

  for (const name of ["ingest", "analytics", "webhook"] as const) {
    const surface = config.surfaces[name];
    for (const rule of surface.rules) {
      for (const windowMs of rule.windowsMs) {
        if (windowMs > config.retentionMs) {
          throw new Error(`${SLO_ENV.retentionMs} (${config.retentionMs}) must be >= every burn window (${windowMs})`);
        }
      }
    }
  }

  let maintenanceWindow: ParsedSloConfig["maintenanceWindow"];
  const fromRaw = env[SLO_ENV.maintenanceFromMs];
  const untilRaw = env[SLO_ENV.maintenanceUntilMs];
  if ((fromRaw !== undefined && fromRaw !== "") || (untilRaw !== undefined && untilRaw !== "")) {
    const fromMs = envNumber(env, SLO_ENV.maintenanceFromMs, Number.NaN, { min: 0 });
    const untilMs = envNumber(env, SLO_ENV.maintenanceUntilMs, Number.NaN, { min: 0 });
    if (untilMs <= fromMs) throw new Error(`${SLO_ENV.maintenanceUntilMs} must be after ${SLO_ENV.maintenanceFromMs}`);
    maintenanceWindow = { fromMs, untilMs };
  }

  return { config, maintenanceWindow };
}

// ------------------------------------------------------------------ samples

export interface SliSample {
  atMs: number;
  lagMs: number;
  good: boolean;
  ledger: number | null;
}

/**
 * Recorded samples for each SLI surface. History is bounded by `retentionMs`:
 * samples older than `now - retentionMs` are pruned on every record/read.
 */
export class SliRecorder {
  private samples: Record<SloSurfaceName, SliSample[]> = { ingest: [], analytics: [], webhook: [] };
  private readonly config: SloConfig;

  constructor(config: SloConfig) {
    this.config = config;
  }

  record(surface: SloSurfaceName, input: { atMs: number; lagMs: number; ledger?: number | null; thresholdMs?: number }): SliSample {
    const threshold = input.thresholdMs ?? this.config.surfaces[surface].staleAfterMs;
    const lagMs = Math.max(0, input.lagMs);
    const sample: SliSample = {
      atMs: input.atMs,
      lagMs,
      good: lagMs <= threshold,
      ledger: input.ledger ?? null,
    };
    const list = this.samples[surface];
    list.push(sample);
    this.prune(surface, input.atMs);
    return sample;
  }

  prune(surface: SloSurfaceName, nowMs: number): void {
    const cutoff = nowMs - this.config.retentionMs;
    const list = this.samples[surface];
    let drop = 0;
    while (drop < list.length && list[drop].atMs < cutoff) drop++;
    if (drop > 0) list.splice(0, drop);
  }

  /** Drop all history, e.g. on restart or after a backfill. */
  reset(surface?: SloSurfaceName): void {
    if (surface) this.samples[surface] = [];
    else this.samples = { ingest: [], analytics: [], webhook: [] };
  }

  history(surface: SloSurfaceName, nowMs: number, windowMs?: number): SliSample[] {
    this.prune(surface, nowMs);
    const list = this.samples[surface];
    if (windowMs === undefined) return list.slice();
    const cutoff = nowMs - windowMs;
    return list.filter((s) => s.atMs >= cutoff && s.atMs <= nowMs);
  }

  latest(surface: SloSurfaceName, nowMs: number): SliSample | undefined {
    this.prune(surface, nowMs);
    const list = this.samples[surface];
    return list.length > 0 ? list[list.length - 1] : undefined;
  }
}

// -------------------------------------------------------------- burn math

export interface WindowBurn {
  window_ms: number;
  samples: number;
  bad_samples: number;
  error_ratio: number;
  burn_rate: number;
}

/** Burn rate over one window: (bad / total) / (1 - objective). */
export function burnRate(
  samples: SliSample[],
  windowMs: number,
  nowMs: number,
  objective: number
): WindowBurn {
  const from = nowMs - windowMs;
  let total = 0;
  let bad = 0;
  for (const sample of samples) {
    if (sample.atMs < from || sample.atMs > nowMs) continue;
    total++;
    if (!sample.good) bad++;
  }
  const errorRatio = total > 0 ? bad / total : 0;
  const budget = 1 - objective;
  return {
    window_ms: windowMs,
    samples: total,
    bad_samples: bad,
    error_ratio: errorRatio,
    burn_rate: budget > 0 ? errorRatio / budget : 0,
  };
}

export interface BudgetRemaining {
  /** Fraction of the window's error budget left, in [0, 1]. */
  fraction: number;
  /** Milliseconds of allowed bad time left in the window. */
  remaining_ms: number;
  budget_ms: number;
  consumed_ms: number;
}

export function errorBudgetRemaining(
  samples: SliSample[],
  windowMs: number,
  nowMs: number,
  objective: number
): BudgetRemaining {
  const from = nowMs - windowMs;
  let total = 0;
  let bad = 0;
  for (const sample of samples) {
    if (sample.atMs < from || sample.atMs > nowMs) continue;
    total++;
    if (!sample.good) bad++;
  }
  const badFraction = total > 0 ? bad / total : 0;
  const budgetMs = Math.max(0, windowMs * (1 - objective));
  const consumedMs = Math.min(windowMs, badFraction * windowMs);
  const remainingMs = Math.max(0, budgetMs - consumedMs);
  return {
    fraction: budgetMs > 0 ? Math.min(1, Math.max(0, remainingMs / budgetMs)) : 1,
    remaining_ms: remainingMs,
    budget_ms: budgetMs,
    consumed_ms: consumedMs,
  };
}

// ------------------------------------------------------------- freshness

export interface Freshness {
  surface: ReadSurface;
  as_of_ledger: number | null;
  as_of_ms: number | null;
  lag_seconds: number;
  stale: boolean;
  checked_at_ms: number;
  slo_ms: number;
}

/**
 * Freshness contract for read APIs.
 *
 * Lag is `max(0, now - asOf)` after clamping ledger time against wall-clock
 * skew: a ledger timestamp ahead of the local clock (within `maxClockSkewMs`
 * or beyond it) is never treated as negative lag or as stale. If the ledger
 * clock is more than `maxClockSkewMs` behind wall time, the excess counts as
 * lag so a wedged ledger clock still turns stale.
 */
export function computeFreshness(input: {
  surface: ReadSurface;
  nowMs: number;
  asOfMs: number | null;
  ledger: number | null;
  staleAfterMs: number;
  maxClockSkewMs: number;
}): Freshness {
  const checkedAt = input.nowMs;
  if (input.asOfMs === null || input.ledger === null) {
    return {
      surface: input.surface,
      as_of_ledger: input.ledger,
      as_of_ms: input.asOfMs,
      lag_seconds: 0,
      stale: false,
      checked_at_ms: checkedAt,
      slo_ms: input.staleAfterMs,
    };
  }
  let lagMs: number;
  const raw = input.nowMs - input.asOfMs;
  if (raw < 0) {
    // Ledger time ahead of wall clock: clock skew, never negative lag.
    lagMs = 0;
  } else if (raw > input.maxClockSkewMs) {
    lagMs = raw - input.maxClockSkewMs;
  } else {
    lagMs = 0;
  }
  return {
    surface: input.surface,
    as_of_ledger: input.ledger,
    as_of_ms: input.asOfMs,
    lag_seconds: Math.round(lagMs / 100) / 10,
    stale: lagMs > input.staleAfterMs,
    checked_at_ms: checkedAt,
    slo_ms: input.staleAfterMs,
  };
}

// ---------------------------------------------------------------- alerts

export interface SloAlertPayload {
  rule: string;
  surface: SloSurfaceName | "delivery";
  severity: AlertSeverity;
  state: "firing" | "resolved";
  dedupe_key: string;
  cause: AlertCause;
  burn_rate: number;
  windows: WindowBurn[];
  as_of_ledger: number | null;
  summary: string;
  fired_at_ms: number;
  resolved_at_ms?: number;
}

interface PersistedAlertState {
  active: Record<string, { firedAtMs: number; lastSentMs: number; severity: AlertSeverity; dedupeKey: string }>;
  cooldownUntil: Record<string, number>;
}

export interface KvStateStore {
  getState(key: string): string | undefined;
  setState(key: string, value: string): void;
}

export interface SloAlertSink {
  /** Deliver an alert through the outbox/webhook path. */
  emit(payload: SloAlertPayload, raw: Record<string, unknown>): void;
  /** Always-available fallback so a lagging alert path is never silent. */
  fallback(payload: SloAlertPayload): void;
}

export interface SloSurfaceStatus {
  objective: number;
  window_ms: number;
  stale_after_ms: number;
  state: "healthy" | "at_risk" | "breaching" | "suppressed" | "unknown";
  current_burn: number;
  error_budget: BudgetRemaining;
  latest_lag_ms: number | null;
  latest_good: boolean | null;
  samples: number;
}

export interface SloStatus {
  generated_at_ms: number;
  enabled: boolean;
  suppressed: boolean;
  suppression: { reason: string; until_ms: number | null } | null;
  maintenance: { from_ms: number; until_ms: number } | null;
  surfaces: Record<SloSurfaceName, SloSurfaceStatus>;
  active_alerts: Array<{ key: string; rule: string; surface: string; severity: AlertSeverity; fired_at_ms: number }>;
  delivery: {
    dead: number;
    pending: number;
    oldest_pending_age_ms: number;
    meta_alert: boolean;
    last_checked_at_ms: number | null;
  };
  freshness: Freshness;
}

const STATE_KEY = "slo_state_v1";
const SUPPRESSION_KEY = "slo_suppression_v1";
const MAINTENANCE_KEY = "slo_maintenance_v1";

const ALERT_NAMESPACE = "streampay.slo.alert";
const CONTRACT_LEDGER = 1;
const CONTRACT_CURSOR = "slo";

export class SloService {
  private readonly recorder: SliRecorder;
  private state: PersistedAlertState = { active: {}, cooldownUntil: {} };
  private suppression: { reason: string; untilMs: number | null } | null = null;
  private maintenance: { fromMs: number; untilMs: number } | null = null;
  private delivery = { dead: 0, pending: 0, oldest_pending_age_ms: 0, meta_alert: false, last_checked_at_ms: null as number | null };
  private rpcHealthy: boolean | null = null;
  private alertSeq = 0;

  constructor(
    readonly config: SloConfig,
    private readonly stateStore: KvStateStore,
    private readonly sink: SloAlertSink,
    private readonly now: () => number = () => Date.now()
  ) {
    this.recorder = new SliRecorder(config);
    this.loadState();
  }

  private loadState(): void {
    try {
      const raw = this.stateStore.getState(STATE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedAlertState>;
        this.state = {
          active: parsed.active && typeof parsed.active === "object" ? parsed.active : {},
          cooldownUntil: parsed.cooldownUntil && typeof parsed.cooldownUntil === "object" ? parsed.cooldownUntil : {},
        };
      }
      const sup = this.stateStore.getState(SUPPRESSION_KEY);
      if (sup) this.suppression = JSON.parse(sup) as { reason: string; untilMs: number | null };
      const maint = this.stateStore.getState(MAINTENANCE_KEY);
      if (maint) this.maintenance = JSON.parse(maint) as { fromMs: number; untilMs: number };
    } catch {
      // A corrupt state row must not stop the indexer; start clean and rewrite.
      this.state = { active: {}, cooldownUntil: {} };
    }
  }

  private saveState(): void {
    this.stateStore.setState(STATE_KEY, JSON.stringify(this.state));
  }

  getRecorder(): SliRecorder {
    return this.recorder;
  }

  /** Mark the process (re)start: drop stale samples and suppress alerts during catch-up. */
  noteRestart(reason = "process_start", untilMs?: number | null): void {
    const now = this.now();
    this.recorder.reset();
    this.suppression = {
      reason,
      untilMs: untilMs ?? (this.config.restartSuppressionMs > 0 ? now + this.config.restartSuppressionMs : null),
    };
    this.stateStore.setState(SUPPRESSION_KEY, JSON.stringify(this.suppression));
    // Keep active alerts for dedupe/resolved continuity across a restart.
  }

  /** Called once ingestion has caught up after a restart. */
  noteCatchUpComplete(nowMs: number = this.now()): void {
    if (this.suppression && this.suppression.reason !== "maintenance") {
      this.suppression = null;
      this.stateStore.setState(SUPPRESSION_KEY, "");
      this.recorder.reset();
    }
  }

  setMaintenance(fromMs: number, untilMs: number): void {
    if (untilMs <= fromMs) throw new Error("maintenance window must end after it starts");
    this.maintenance = { fromMs, untilMs };
    this.stateStore.setState(MAINTENANCE_KEY, JSON.stringify(this.maintenance));
  }

  clearMaintenance(): void {
    this.maintenance = null;
    this.stateStore.setState(MAINTENANCE_KEY, "");
  }

  setRpcHealthy(healthy: boolean | null): void {
    this.rpcHealthy = healthy;
  }

  record(surface: SloSurfaceName, input: { atMs?: number; lagMs: number; ledger?: number | null; thresholdMs?: number }): SliSample {
    const atMs = input.atMs ?? this.now();
    return this.recorder.record(surface, {
      atMs,
      lagMs: input.lagMs,
      ledger: input.ledger ?? null,
      thresholdMs: input.thresholdMs,
    });
  }

  private isSuppressed(nowMs: number): boolean {
    if (this.suppression) {
      if (this.suppression.untilMs === null || nowMs < this.suppression.untilMs) return true;
      // Restart suppression expired: clear it and re-baseline.
      this.suppression = null;
      this.stateStore.setState(SUPPRESSION_KEY, "");
      this.recorder.reset();
    }
    if (this.maintenance && nowMs >= this.maintenance.fromMs && nowMs < this.maintenance.untilMs) {
      return true;
    }
    return false;
  }

  private inferCause(explicit?: AlertCause): AlertCause {
    if (explicit) return explicit;
    if (this.rpcHealthy === false) return "upstream_rpc";
    return "indexer_fault";
  }

  private emitAlert(payload: SloAlertPayload): void {
    this.alertSeq++;
    const streamId = null;
    const raw: Record<string, unknown> = {
      ...payload,
      alert_id: `${payload.dedupe_key}:${payload.state}:${payload.fired_at_ms}:${this.alertSeq}`,
    };
    try {
      this.sink.emit(payload, raw);
    } catch {
      this.sink.fallback(payload);
    }
  }

  private evaluateRule(
    surface: SloSurfaceName,
    rule: BurnRuleConfig,
    objective: number,
    nowMs: number,
    cause: AlertCause,
    asOfLedger: number | null
  ): SloAlertPayload | null {
    const key = `${surface}:${rule.name}`;
    const windows = rule.windowsMs.map((windowMs) =>
      burnRate(this.recorder.history(surface, nowMs, windowMs), windowMs, nowMs, objective)
    );
    // A rule needs at least one sample in every window; an empty window is
    // "unknown", not "healthy", so a freshly started process cannot page.
    const enough = windows.every((w) => w.samples > 0);
    const firing = enough && windows.every((w) => w.burn_rate >= rule.burnRate);
    const active = this.state.active[key];

    if (firing) {
      const cooldownUntil = this.state.cooldownUntil[key] ?? 0;
      if (!active && nowMs < cooldownUntil) return null;
      if (active && this.config.repeatMs > 0 && nowMs - active.lastSentMs >= this.config.repeatMs) {
        active.lastSentMs = nowMs;
        this.saveState();
      } else if (active) {
        return null;
      } else {
        this.state.active[key] = {
          firedAtMs: nowMs,
          lastSentMs: nowMs,
          severity: rule.severity,
          dedupeKey: `${ALERT_NAMESPACE}:${key}`,
        };
        this.saveState();
      }
      const worst = Math.max(...windows.map((w) => w.burn_rate));
      const dedupeKey = this.state.active[key]?.dedupeKey ?? `${ALERT_NAMESPACE}:${key}`;
      return {
        rule: rule.name,
        surface,
        severity: rule.severity,
        state: "firing",
        dedupe_key: dedupeKey,
        cause,
        burn_rate: worst,
        windows,
        as_of_ledger: asOfLedger,
        summary: `${surface} ${rule.name} burn rate ${worst.toFixed(2)} >= ${rule.burnRate} (${cause})`,
        fired_at_ms: nowMs,
      };
    }

    if (active) {
      delete this.state.active[key];
      this.state.cooldownUntil[key] = nowMs + this.config.cooldownMs;
      this.saveState();
      return {
        rule: rule.name,
        surface,
        severity: rule.severity,
        state: "resolved",
        dedupe_key: active.dedupeKey,
        cause,
        burn_rate: Math.max(0, ...windows.map((w) => w.burn_rate)),
        windows,
        as_of_ledger: asOfLedger,
        summary: `${surface} ${rule.name} resolved`,
        fired_at_ms: active.firedAtMs,
        resolved_at_ms: nowMs,
      };
    }
    return null;
  }

  /** Evaluate delivery-path health: dead letters or a lagging outbox raise a meta-alert. */
  evaluateDelivery(stats: Pick<OutboxStats, "depth" | "oldestPendingAgeMs">, nowMs: number = this.now()): SloAlertPayload | null {
    const dead = stats.depth.dead ?? 0;
    const pending = (stats.depth.pending ?? 0) + (stats.depth.in_flight ?? 0);
    const lagging = stats.oldestPendingAgeMs > this.config.metaAlertOutboxLagMs;
    const meta = dead > 0 || lagging;
    this.delivery = {
      dead,
      pending,
      oldest_pending_age_ms: stats.oldestPendingAgeMs,
      meta_alert: meta,
      last_checked_at_ms: nowMs,
    };
    const key = "delivery:outbox-lag";
    const active = this.state.active[key];
    if (meta) {
      if (active && !(this.config.repeatMs > 0 && nowMs - active.lastSentMs >= this.config.repeatMs)) return null;
      if (!active) {
        if (nowMs < (this.state.cooldownUntil[key] ?? 0)) return null;
        this.state.active[key] = {
          firedAtMs: nowMs,
          lastSentMs: nowMs,
          severity: "ticket",
          dedupeKey: `${ALERT_NAMESPACE}:${key}`,
        };
      } else {
        active.lastSentMs = nowMs;
      }
      this.saveState();
      const payload: SloAlertPayload = {
        rule: "alert-delivery-lag",
        surface: "delivery",
        severity: "ticket",
        state: "firing",
        dedupe_key: this.state.active[key].dedupeKey,
        cause: "alert_delivery",
        burn_rate: 0,
        windows: [],
        as_of_ledger: null,
        summary: `alert delivery path degraded: dead=${dead} oldest_pending_ms=${stats.oldestPendingAgeMs}`,
        fired_at_ms: nowMs,
      };
      // Always log the meta-alert so a broken delivery path stays visible.
      this.sink.fallback(payload);
      this.emitAlert(payload);
      return payload;
    }
    if (active) {
      delete this.state.active[key];
      this.state.cooldownUntil[key] = nowMs + this.config.cooldownMs;
      this.saveState();
      const payload: SloAlertPayload = {
        rule: "alert-delivery-lag",
        surface: "delivery",
        severity: "ticket",
        state: "resolved",
        dedupe_key: active.dedupeKey,
        cause: "alert_delivery",
        burn_rate: 0,
        windows: [],
        as_of_ledger: null,
        summary: "alert delivery path recovered",
        fired_at_ms: active.firedAtMs,
        resolved_at_ms: nowMs,
      };
      this.emitAlert(payload);
      return payload;
    }
    return null;
  }

  /** Evaluate every surface and rule. Returns the alerts emitted this pass. */
  evaluate(
    input: { nowMs?: number; cause?: AlertCause; outbox?: Pick<OutboxStats, "depth" | "oldestPendingAgeMs"> } = {}
  ): SloAlertPayload[] {
    const nowMs = input.nowMs ?? this.now();
    const emitted: SloAlertPayload[] = [];
    if (input.outbox) {
      const meta = this.evaluateDelivery(input.outbox, nowMs);
      if (meta) emitted.push(meta);
    }
    if (!this.config.enabled) return emitted;
    if (this.isSuppressed(nowMs)) return emitted;

    const cause = this.inferCause(input.cause);
    const ingestLatest = this.recorder.latest("ingest", nowMs);
    const asOfLedger = ingestLatest?.ledger ?? null;
    for (const surface of ["ingest", "analytics", "webhook"] as const) {
      const surfaceCfg = this.config.surfaces[surface];
      for (const rule of surfaceCfg.rules) {
        const alert = this.evaluateRule(surface, rule, surfaceCfg.objective, nowMs, cause, asOfLedger);
        if (alert) {
          this.emitAlert(alert);
          emitted.push(alert);
        }
      }
    }
    return emitted;
  }

  status(nowMs: number = this.now()): SloStatus {
    const suppressed = this.config.enabled ? this.isSuppressed(nowMs) : false;
    const surfaces = {} as Record<SloSurfaceName, SloSurfaceStatus>;
    for (const surface of ["ingest", "analytics", "webhook"] as const) {
      const cfg = this.config.surfaces[surface];
      const samples = this.recorder.history(surface, nowMs, cfg.windowMs);
      const burn = burnRate(samples, cfg.windowMs, nowMs, cfg.objective);
      const budget = errorBudgetRemaining(samples, cfg.windowMs, nowMs, cfg.objective);
      const latest = this.recorder.latest(surface, nowMs);
      let state: SloSurfaceStatus["state"];
      if (!this.config.enabled || samples.length === 0) state = "unknown";
      else if (suppressed) state = "suppressed";
      else if (cfg.rules.some((r) => burnRate(this.recorder.history(surface, nowMs, r.windowsMs[0]), r.windowsMs[0], nowMs, cfg.objective).burn_rate >= r.burnRate)) {
        state = "breaching";
      } else if (budget.fraction < 0.5 || burn.burn_rate >= 1) state = "at_risk";
      else state = "healthy";
      surfaces[surface] = {
        objective: cfg.objective,
        window_ms: cfg.windowMs,
        stale_after_ms: cfg.staleAfterMs,
        state,
        current_burn: burn.burn_rate,
        error_budget: budget,
        latest_lag_ms: latest ? latest.lagMs : null,
        latest_good: latest ? latest.good : null,
        samples: samples.length,
      };
    }
    const activeAlerts = Object.entries(this.state.active).map(([key, value]) => {
      const [surface, ...ruleParts] = key.split(":");
      return {
        key,
        rule: ruleParts.join(":"),
        surface,
        severity: value.severity,
        fired_at_ms: value.firedAtMs,
      };
    });
    return {
      generated_at_ms: nowMs,
      enabled: this.config.enabled,
      suppressed,
      suppression: this.suppression
        ? { reason: this.suppression.reason, until_ms: this.suppression.untilMs }
        : null,
      maintenance: this.maintenance ? { from_ms: this.maintenance.fromMs, until_ms: this.maintenance.untilMs } : null,
      surfaces,
      active_alerts: activeAlerts,
      delivery: { ...this.delivery },
      freshness: this.freshness("rest", nowMs),
    };
  }

  /** Current freshness of a read surface, derived from the latest ingest sample. */
  freshness(surface: ReadSurface, nowMs: number = this.now()): Freshness {
    const latest = this.recorder.latest("ingest", nowMs);
    if (!latest || latest.ledger === null) {
      return computeFreshness({
        surface,
        nowMs,
        asOfMs: null,
        ledger: null,
        staleAfterMs: this.config.readSurfaceStaleAfterMs,
        maxClockSkewMs: this.config.maxClockSkewMs,
      });
    }
    // `latest.lagMs` is already the measured lag at sample time; advance it by
    // the time elapsed since that sample so an idle reader sees it age.
    const elapsed = Math.max(0, nowMs - latest.atMs);
    const lagMs = latest.lagMs + elapsed;
    return computeFreshness({
      surface,
      nowMs,
      asOfMs: nowMs - lagMs,
      ledger: latest.ledger,
      staleAfterMs: this.config.readSurfaceStaleAfterMs,
      maxClockSkewMs: this.config.maxClockSkewMs,
    });
  }
}

/**
 * Build an outbox-backed alert sink. Alerts are written as `slo_alert` journal
 * rows (`stream_id = null`) so push consumers receive them through the normal
 * dispatcher, pull consumers can replay them, and dead letters stay visible in
 * `/api/outbox/intents`. The fallback always logs.
 */
export function outboxAlertSink(
  enqueue: (event: {
    id: string;
    name: string;
    streamId: string | null;
    ledger: number;
    ledgerCursor: string;
    payload: Record<string, unknown>;
  }) => void,
  log: (line: string) => void = (line) => console.warn(line)
): SloAlertSink {
  return {
    emit(_payload, raw) {
      const id = String(raw["alert_id"] ?? `${ALERT_NAMESPACE}:${Date.now()}`);
      enqueue({
        id,
        name: "slo_alert",
        streamId: null,
        ledger: CONTRACT_LEDGER,
        ledgerCursor: CONTRACT_CURSOR,
        payload: raw,
      });
    },
    fallback(payload) {
      log(
        `[slo-alert] ${payload.state} ${payload.surface}/${payload.rule} severity=${payload.severity} cause=${payload.cause}: ${payload.summary}`
      );
    },
  };
}
