/**
 * Indexer lag SLOs, burn-rate alerting and read freshness (issue #828).
 *
 * Three surfaces each get a lag SLI, sampled on a fixed cadence into SQLite:
 *
 *   ingestion  seconds the indexed-through ledger trails the RPC tip
 *              (ledger delta x the configured ledger-close estimate; when no
 *              RPC endpoint answers, wall-clock age of the newest journalled
 *              ledger close, and the cause is classified `rpc_outage`).
 *   analytics  worst materialized-view staleness (now - watermark event time).
 *   webhook    age of the oldest undelivered outbox intent / pending webhook
 *              delivery, whichever is older — the delay a consumer sees.
 *
 * A sample is "good" when its lag is at or under the surface threshold.
 * Samples taken during a declared maintenance window, the post-restart grace
 * period, an active backfill, or under clock skew beyond tolerance are
 * recorded (so the gap is visible) but excluded from burn/budget math
 * (`counted = 0`): planned or unmeasurable time must not burn the budget,
 * and must not page either. Samples are retained `retentionDays` (default
 * 35, covering the 30-day SLO window plus the slowest alert window).
 *
 * Alerting is multi-window burn rate (Google SRE workbook): a tier fires
 * only when BOTH its long and short windows burn at or above the tier rate,
 * so a brief spike cannot page and a recovered incident stops paging
 * quickly. Defaults: page at 14.4x over 1h+5m, page at 6x over 6h+30m,
 * ticket at 1x over 3d+6h, against a 99.9% / 30-day target. Alert state is
 * durable: an incident notifies once on firing, re-notifies at most once
 * per cooldown while it keeps burning, and notifies once on resolution
 * (short-window burn below half the tier rate — hysteresis against flap).
 * Delivery rides the existing webhook queue (`indexer.slo_alert`, deduped
 * per incident transition), so retries/dead-lettering are inherited; the
 * status endpoint exposes that queue's depth and dead letters so a lagging
 * alert path is itself visible.
 */

import type Database from "better-sqlite3";

export const SLO_SURFACES = ["ingestion", "analytics", "webhook"] as const;
export type SloSurface = (typeof SLO_SURFACES)[number];

export type SloCause =
  | "none"
  | "rpc_outage"
  | "indexer_fault"
  | "analytics_refresh"
  | "webhook_delivery"
  | "unknown";

export type SuppressionReason = "maintenance" | "restart_grace" | "backfill" | "clock_skew";

export interface SloTier {
  name: string;
  severity: "page" | "ticket";
  longWindowMs: number;
  shortWindowMs: number;
  burnRate: number;
}

export interface MaintenanceWindow {
  startMs: number;
  endMs: number;
}

export interface SloConfig {
  enabled: boolean;
  /** Fraction of samples that must be good, e.g. 0.999. */
  target: number;
  /** Rolling SLO / error-budget window. */
  windowDays: number;
  sampleIntervalMs: number;
  /** Per-surface good-sample lag thresholds, seconds. */
  thresholdsSeconds: Record<SloSurface, number>;
  tiers: SloTier[];
  /** Minimum counted samples in a window before its burn rate is trusted. */
  minSamples: number;
  /** Re-notification interval for a still-firing incident. */
  alertCooldownMs: number;
  /** Resolve when short-window burn falls below tier burn x this ratio. */
  resolveRatio: number;
  /** Alert suppression after process start (catch-up must not page). */
  restartGraceMs: number;
  retentionDays: number;
  /** Source timestamps this far in the future mark the sample unmeasurable. */
  clockSkewToleranceSeconds: number;
  /** Seconds per ledger, for converting ingestion ledger delta to lag. */
  ledgerSeconds: number;
  maintenanceWindows: MaintenanceWindow[];
}

export const DEFAULT_SLO_CONFIG: SloConfig = {
  enabled: true,
  target: 0.999,
  windowDays: 30,
  sampleIntervalMs: 15_000,
  thresholdsSeconds: { ingestion: 30, analytics: 30, webhook: 60 },
  tiers: [
    { name: "fast", severity: "page", longWindowMs: 3_600_000, shortWindowMs: 300_000, burnRate: 14.4 },
    { name: "slow", severity: "page", longWindowMs: 6 * 3_600_000, shortWindowMs: 1_800_000, burnRate: 6 },
    { name: "ticket", severity: "ticket", longWindowMs: 72 * 3_600_000, shortWindowMs: 6 * 3_600_000, burnRate: 1 },
  ],
  minSamples: 3,
  alertCooldownMs: 3_600_000,
  resolveRatio: 0.5,
  restartGraceMs: 300_000,
  retentionDays: 35,
  clockSkewToleranceSeconds: 30,
  ledgerSeconds: 5,
  maintenanceWindows: [],
};

export class SloConfigError extends Error {}

/** Merge overrides over defaults and validate; invalid config fails startup. */
export function resolveSloConfig(overrides: Partial<SloConfig> = {}): SloConfig {
  const defined = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
  const config: SloConfig = {
    ...DEFAULT_SLO_CONFIG,
    ...defined,
    thresholdsSeconds: { ...DEFAULT_SLO_CONFIG.thresholdsSeconds, ...overrides.thresholdsSeconds },
    tiers: overrides.tiers ?? DEFAULT_SLO_CONFIG.tiers.map((tier) => ({ ...tier })),
    maintenanceWindows: overrides.maintenanceWindows ?? [],
  };
  const fail = (message: string): never => {
    throw new SloConfigError(`invalid SLO configuration: ${message}`);
  };
  if (!(config.target > 0.5 && config.target < 1)) fail(`target must be in (0.5, 1), got ${config.target}`);
  if (!Number.isFinite(config.windowDays) || config.windowDays < 1 || config.windowDays > 366) {
    fail(`windowDays must be between 1 and 366, got ${config.windowDays}`);
  }
  if (!Number.isInteger(config.sampleIntervalMs) || config.sampleIntervalMs < 100) {
    fail(`sampleIntervalMs must be an integer >= 100, got ${config.sampleIntervalMs}`);
  }
  for (const surface of SLO_SURFACES) {
    const threshold = config.thresholdsSeconds[surface];
    if (!Number.isFinite(threshold) || threshold <= 0) fail(`thresholdsSeconds.${surface} must be > 0, got ${threshold}`);
  }
  if (config.tiers.length === 0) fail("at least one alert tier is required");
  const tierNames = new Set<string>();
  let previousBurn = Number.POSITIVE_INFINITY;
  for (const tier of config.tiers) {
    if (!tier.name || tierNames.has(tier.name)) fail(`tier names must be unique and non-empty, got '${tier.name}'`);
    tierNames.add(tier.name);
    if (!(tier.shortWindowMs > 0) || !(tier.longWindowMs > tier.shortWindowMs)) {
      fail(`tier '${tier.name}' needs 0 < shortWindowMs < longWindowMs`);
    }
    if (!Number.isFinite(tier.burnRate) || tier.burnRate <= 0) fail(`tier '${tier.name}' burnRate must be > 0`);
    if (tier.burnRate > previousBurn) fail("tier burn rates must be non-increasing (fastest tier first)");
    previousBurn = tier.burnRate;
    if (tier.longWindowMs > config.retentionDays * 86_400_000) {
      fail(`tier '${tier.name}' long window exceeds sample retention (${config.retentionDays}d)`);
    }
  }
  if (!Number.isInteger(config.minSamples) || config.minSamples < 1) fail("minSamples must be a positive integer");
  if (!(config.alertCooldownMs >= 0)) fail("alertCooldownMs must be >= 0");
  if (!(config.resolveRatio > 0 && config.resolveRatio < 1)) fail("resolveRatio must be in (0, 1)");
  if (!(config.restartGraceMs >= 0)) fail("restartGraceMs must be >= 0");
  if (!Number.isFinite(config.retentionDays) || config.retentionDays < config.windowDays) {
    fail(`retentionDays (${config.retentionDays}) must cover the SLO window (${config.windowDays}d)`);
  }
  if (!(config.clockSkewToleranceSeconds >= 0)) fail("clockSkewToleranceSeconds must be >= 0");
  if (!(config.ledgerSeconds > 0)) fail("ledgerSeconds must be > 0");
  for (const window of config.maintenanceWindows) {
    if (!Number.isFinite(window.startMs) || !Number.isFinite(window.endMs) || window.endMs <= window.startMs) {
      fail("maintenance windows need finite startMs < endMs");
    }
  }
  return config;
}

/**
 * SLO configuration from the environment. Every value is validated by
 * `resolveSloConfig`, so a malformed threshold stops the indexer at boot
 * instead of silently alerting (or not alerting) on defaults.
 */
export function sloConfigFromEnv(env: Record<string, string | undefined>): SloConfig {
  const num = (name: string): number | undefined => {
    const raw = env[name]?.trim();
    if (raw === undefined || raw === "") return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new SloConfigError(`${name} must be a number, got '${raw}'`);
    return value;
  };
  const enabledRaw = env.SLO_ENABLED?.trim();
  if (enabledRaw !== undefined && enabledRaw !== "" && enabledRaw !== "0" && enabledRaw !== "1") {
    throw new SloConfigError(`SLO_ENABLED must be 0 or 1, got '${enabledRaw}'`);
  }
  const maintenanceWindows: MaintenanceWindow[] = [];
  const maintenanceUntil = env.SLO_MAINTENANCE_UNTIL?.trim();
  if (maintenanceUntil) {
    const endMs = Date.parse(maintenanceUntil);
    if (!Number.isFinite(endMs)) {
      throw new SloConfigError(`SLO_MAINTENANCE_UNTIL must be an ISO-8601 timestamp, got '${maintenanceUntil}'`);
    }
    // Declared from boot until the given instant; a past instant is a no-op
    // window rather than an error, so a stale env var cannot block a deploy.
    maintenanceWindows.push({ startMs: 0, endMs });
  }
  const windowsRaw = env.SLO_MAINTENANCE_WINDOWS?.trim();
  if (windowsRaw) {
    for (const part of windowsRaw.split(",")) {
      const [start, end] = part.split("/").map((piece) => piece.trim());
      const startMs = Date.parse(start ?? "");
      const endMs = Date.parse(end ?? "");
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
        throw new SloConfigError(
          `SLO_MAINTENANCE_WINDOWS entries must be '<startISO>/<endISO>', got '${part.trim()}'`
        );
      }
      maintenanceWindows.push({ startMs, endMs });
    }
  }
  const tiers = DEFAULT_SLO_CONFIG.tiers.map((tier) => ({ ...tier }));
  const tierEnv: Array<[number, string, string, string]> = [
    [0, "SLO_PAGE_FAST_BURN_RATE", "SLO_PAGE_FAST_LONG_WINDOW_SECONDS", "SLO_PAGE_FAST_SHORT_WINDOW_SECONDS"],
    [1, "SLO_PAGE_SLOW_BURN_RATE", "SLO_PAGE_SLOW_LONG_WINDOW_SECONDS", "SLO_PAGE_SLOW_SHORT_WINDOW_SECONDS"],
    [2, "SLO_TICKET_BURN_RATE", "SLO_TICKET_LONG_WINDOW_SECONDS", "SLO_TICKET_SHORT_WINDOW_SECONDS"],
  ];
  for (const [index, burnName, longName, shortName] of tierEnv) {
    const burn = num(burnName);
    const longSeconds = num(longName);
    const shortSeconds = num(shortName);
    if (burn !== undefined) tiers[index].burnRate = burn;
    if (longSeconds !== undefined) tiers[index].longWindowMs = longSeconds * 1000;
    if (shortSeconds !== undefined) tiers[index].shortWindowMs = shortSeconds * 1000;
  }
  return resolveSloConfig({
    enabled: enabledRaw !== "0",
    target: num("SLO_TARGET"),
    windowDays: num("SLO_WINDOW_DAYS"),
    sampleIntervalMs: num("SLO_SAMPLE_INTERVAL_MS"),
    thresholdsSeconds: {
      ingestion: num("SLO_INGESTION_LAG_SECONDS") ?? DEFAULT_SLO_CONFIG.thresholdsSeconds.ingestion,
      analytics: num("SLO_ANALYTICS_STALENESS_SECONDS") ?? DEFAULT_SLO_CONFIG.thresholdsSeconds.analytics,
      webhook: num("SLO_WEBHOOK_DELAY_SECONDS") ?? DEFAULT_SLO_CONFIG.thresholdsSeconds.webhook,
    },
    tiers,
    minSamples: num("SLO_MIN_SAMPLES"),
    alertCooldownMs: num("SLO_ALERT_COOLDOWN_MS"),
    restartGraceMs: num("SLO_RESTART_GRACE_MS"),
    retentionDays: num("SLO_RETENTION_DAYS"),
    clockSkewToleranceSeconds: num("SLO_CLOCK_SKEW_TOLERANCE_SECONDS"),
    ledgerSeconds: num("SLO_LEDGER_SECONDS"),
    maintenanceWindows,
  } as Partial<SloConfig>);
}

// ── Burn / budget math (pure; fixture-tested) ────────────────────────────────

export interface WindowCounts {
  total: number;
  bad: number;
}

export interface BurnResult extends WindowCounts {
  /** Null when the window has too few counted samples to trust. */
  burnRate: number | null;
  errorRatio: number | null;
}

/** Burn rate = observed error ratio / budgeted error ratio. 1 = exactly on budget. */
export function burnFromCounts(counts: WindowCounts, target: number, minSamples = 1): BurnResult {
  if (counts.total < minSamples || counts.total === 0) {
    return { ...counts, burnRate: null, errorRatio: null };
  }
  const errorRatio = counts.bad / counts.total;
  return { ...counts, errorRatio, burnRate: errorRatio / (1 - target) };
}

export interface BudgetResult extends WindowCounts {
  allowedBad: number;
  /** 1 = full budget, 0 = exhausted, negative = overspent. Null with no samples. */
  remainingRatio: number | null;
  consumedRatio: number | null;
}

export function budgetFromCounts(counts: WindowCounts, target: number): BudgetResult {
  const allowedBad = counts.total * (1 - target);
  if (counts.total === 0 || allowedBad === 0) {
    return { ...counts, allowedBad, remainingRatio: null, consumedRatio: null };
  }
  const consumedRatio = counts.bad / allowedBad;
  return { ...counts, allowedBad, consumedRatio, remainingRatio: 1 - consumedRatio };
}

/** A tier fires only when both windows burn at/above its rate (multi-window). */
export function tierFiring(tier: SloTier, long: BurnResult, short: BurnResult): boolean {
  return (
    long.burnRate !== null &&
    short.burnRate !== null &&
    long.burnRate >= tier.burnRate &&
    short.burnRate >= tier.burnRate
  );
}

// ── Live readings, freshness, alerts ─────────────────────────────────────────

export interface SurfaceReading {
  lagSeconds: number;
  asOfLedger: number | null;
  cause: SloCause;
  /** Seconds the source clock appears ahead of ours, when detectable. */
  clockSkewSeconds?: number;
  detail?: Record<string, unknown>;
}

export interface AlertDeliveryMeta {
  outbox: {
    pending: number;
    in_flight: number;
    dead: number;
    oldest_pending_age_seconds: number;
    oldest_dead_age_seconds: number;
  };
  webhooks: {
    pending: number;
    dead_letter: number;
    oldest_pending_age_seconds: number;
  };
}

export interface SloSources {
  read(surface: SloSurface): SurfaceReading;
  alertDelivery(): AlertDeliveryMeta;
  /** True while an operator backfill is running (lag is expected). */
  backfilling(): boolean;
}

export interface SloAlert {
  type: "indexer.slo_alert";
  event: "firing" | "resolved";
  renotify: boolean;
  alert_id: string;
  surface: SloSurface;
  tier: string;
  severity: "page" | "ticket";
  target: number;
  burn_rate: { long: number | null; short: number | null; threshold: number };
  windows_seconds: { long: number; short: number };
  budget_remaining_ratio: number | null;
  lag_seconds: number;
  threshold_seconds: number;
  as_of_ledger: number | null;
  /** rpc_outage vs indexer_fault etc. — who owns the fix. */
  cause: SloCause;
  clock_skew_seconds: number;
  detail: Record<string, unknown>;
  alert_delivery: AlertDeliveryMeta;
  runbook: string;
  at: string;
}

/** Returns how many webhook deliveries were queued (0 = no subscribers). */
export type SloAlertSink = (alert: SloAlert) => number;

export interface Freshness {
  surface: SloSurface;
  as_of_ledger: number | null;
  lag_seconds: number;
  threshold_seconds: number;
  stale: boolean;
  cause: SloCause;
  generated_at: string;
}

/** Header names of the freshness contract (docs/INDEXER_OPERATIONS.md). */
export const FRESHNESS_HEADERS = {
  asOfLedger: "X-Streampay-As-Of-Ledger",
  lagSeconds: "X-Streampay-Lag-Seconds",
  stale: "X-Streampay-Stale",
  surface: "X-Streampay-Freshness-Surface",
} as const;

interface AlertStateRow {
  surface: string;
  tier: string;
  state: string;
  incident_id: string | null;
  first_fired_ms: number | null;
  last_notified_ms: number | null;
  last_burn: number | null;
  delivery_queued: number | null;
  delivery_error: string | null;
  updated_ms: number;
}

export class SloService {
  readonly config: SloConfig;
  private readonly db: Database.Database;
  private readonly sources: SloSources;
  private readonly sink: SloAlertSink;
  private readonly now: () => number;
  private readonly startedAtMs: number;
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: {
    db: Database.Database;
    config?: Partial<SloConfig>;
    sources: SloSources;
    sink?: SloAlertSink;
    now?: () => number;
    startedAtMs?: number;
  }) {
    this.config = resolveSloConfig(deps.config);
    this.db = deps.db;
    this.sources = deps.sources;
    this.sink = deps.sink ?? (() => 0);
    this.now = deps.now ?? (() => Date.now());
    this.startedAtMs = deps.startedAtMs ?? this.now();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS slo_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        surface TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        lag_seconds REAL NOT NULL,
        good INTEGER NOT NULL,
        counted INTEGER NOT NULL,
        suppression TEXT,
        cause TEXT NOT NULL,
        as_of_ledger INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_slo_samples_surface_at ON slo_samples(surface, at_ms);
      CREATE TABLE IF NOT EXISTS slo_alert_state (
        surface TEXT NOT NULL,
        tier TEXT NOT NULL,
        state TEXT NOT NULL,
        incident_id TEXT,
        first_fired_ms INTEGER,
        last_notified_ms INTEGER,
        last_burn REAL,
        delivery_queued INTEGER,
        delivery_error TEXT,
        updated_ms INTEGER NOT NULL,
        PRIMARY KEY (surface, tier)
      );
    `);
  }

  start(): void {
    if (this.timer || !this.config.enabled) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        console.error("[indexer] SLO tick failed:", error);
      }
    }, this.config.sampleIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Why alerting/sampling is currently suppressed, if it is. */
  suppressionAt(nowMs: number): { reason: SuppressionReason; untilMs: number | null } | null {
    for (const window of this.config.maintenanceWindows) {
      if (nowMs >= window.startMs && nowMs < window.endMs) {
        return { reason: "maintenance", untilMs: window.endMs };
      }
    }
    const graceUntil = this.startedAtMs + this.config.restartGraceMs;
    if (nowMs < graceUntil) return { reason: "restart_grace", untilMs: graceUntil };
    if (this.sources.backfilling()) return { reason: "backfill", untilMs: null };
    return null;
  }

  /** Live freshness for one surface — the read-API contract values. */
  freshness(surface: SloSurface, nowMs: number = this.now()): Freshness {
    const reading = this.sources.read(surface);
    const lagSeconds = Math.max(0, reading.lagSeconds);
    const threshold = this.config.thresholdsSeconds[surface];
    return {
      surface,
      as_of_ledger: reading.asOfLedger,
      lag_seconds: round3(lagSeconds),
      threshold_seconds: threshold,
      stale: lagSeconds > threshold,
      cause: lagSeconds > threshold ? reading.cause : "none",
      generated_at: new Date(nowMs).toISOString(),
    };
  }

  /**
   * One sampling + evaluation pass: record an SLI sample per surface, prune
   * past retention, then evaluate every tier. Returns alerts sent.
   */
  tick(nowMs: number = this.now()): SloAlert[] {
    if (!this.config.enabled) return [];
    const suppression = this.suppressionAt(nowMs);
    const readings = new Map<SloSurface, SurfaceReading>();
    const insert = this.db.prepare(
      `INSERT INTO slo_samples (surface, at_ms, lag_seconds, good, counted, suppression, cause, as_of_ledger)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const surface of SLO_SURFACES) {
      const reading = this.sources.read(surface);
      readings.set(surface, reading);
      const lagSeconds = Math.max(0, reading.lagSeconds);
      const skew = reading.clockSkewSeconds ?? 0;
      const sampleSuppression: SuppressionReason | null =
        suppression?.reason ?? (skew > this.config.clockSkewToleranceSeconds ? "clock_skew" : null);
      insert.run(
        surface,
        nowMs,
        lagSeconds,
        lagSeconds <= this.config.thresholdsSeconds[surface] ? 1 : 0,
        sampleSuppression === null ? 1 : 0,
        sampleSuppression,
        lagSeconds > this.config.thresholdsSeconds[surface] ? reading.cause : "none",
        reading.asOfLedger
      );
    }
    this.db
      .prepare("DELETE FROM slo_samples WHERE at_ms < ?")
      .run(nowMs - this.config.retentionDays * 86_400_000);
    // During suppression, samples are recorded but no alert transitions run:
    // an incident that was firing stays firing (no false "resolved"), and
    // catch-up lag cannot open a new one.
    if (suppression !== null) return [];
    return this.evaluate(nowMs, readings);
  }

  private counts(surface: SloSurface, windowMs: number, nowMs: number): WindowCounts {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(1 - good), 0) AS bad
         FROM slo_samples WHERE surface = ? AND counted = 1 AND at_ms > ? AND at_ms <= ?`
      )
      .get(surface, nowMs - windowMs, nowMs) as { total: number; bad: number };
    return { total: row.total, bad: row.bad };
  }

  private alertState(surface: SloSurface, tier: string): AlertStateRow | undefined {
    return this.db
      .prepare("SELECT * FROM slo_alert_state WHERE surface = ? AND tier = ?")
      .get(surface, tier) as AlertStateRow | undefined;
  }

  private evaluate(nowMs: number, readings: Map<SloSurface, SurfaceReading>): SloAlert[] {
    const sent: SloAlert[] = [];
    for (const surface of SLO_SURFACES) {
      const reading = readings.get(surface)!;
      for (const tier of this.config.tiers) {
        const long = burnFromCounts(
          this.counts(surface, tier.longWindowMs, nowMs),
          this.config.target,
          this.config.minSamples
        );
        const short = burnFromCounts(
          this.counts(surface, tier.shortWindowMs, nowMs),
          this.config.target,
          this.config.minSamples
        );
        const state = this.alertState(surface, tier.name);
        const firing = tierFiring(tier, long, short);
        if (firing) {
          const isNew = state?.state !== "firing";
          const cooldownElapsed =
            state?.last_notified_ms == null || nowMs - state.last_notified_ms >= this.config.alertCooldownMs;
          if (isNew || cooldownElapsed) {
            const incidentId = isNew ? `slo-${surface}-${tier.name}-${nowMs}` : state!.incident_id!;
            const alert = this.buildAlert("firing", !isNew, incidentId, surface, tier, long, short, reading, nowMs);
            const { queued, error } = this.deliver(alert);
            this.saveState(surface, tier.name, {
              state: "firing",
              incident_id: incidentId,
              first_fired_ms: isNew ? nowMs : state!.first_fired_ms,
              last_notified_ms: nowMs,
              last_burn: long.burnRate,
              delivery_queued: queued,
              delivery_error: error,
              updated_ms: nowMs,
            });
            sent.push(alert);
          } else {
            this.saveState(surface, tier.name, { ...state!, last_burn: long.burnRate, updated_ms: nowMs });
          }
        } else if (state?.state === "firing") {
          // Resolve only on positive evidence of recovery: a short window
          // with enough samples burning below the hysteresis line. Too few
          // samples (e.g. after suppression) leaves the incident open.
          const recovered =
            short.burnRate !== null && short.burnRate < tier.burnRate * this.config.resolveRatio;
          if (recovered) {
            const alert = this.buildAlert(
              "resolved",
              false,
              state.incident_id ?? `slo-${surface}-${tier.name}-${nowMs}`,
              surface,
              tier,
              long,
              short,
              reading,
              nowMs
            );
            const { queued, error } = this.deliver(alert);
            this.saveState(surface, tier.name, {
              state: "resolved",
              incident_id: state.incident_id,
              first_fired_ms: state.first_fired_ms,
              last_notified_ms: nowMs,
              last_burn: long.burnRate,
              delivery_queued: queued,
              delivery_error: error,
              updated_ms: nowMs,
            });
            sent.push(alert);
          }
        }
      }
    }
    return sent;
  }

  private buildAlert(
    event: "firing" | "resolved",
    renotify: boolean,
    incidentId: string,
    surface: SloSurface,
    tier: SloTier,
    long: BurnResult,
    short: BurnResult,
    reading: SurfaceReading,
    nowMs: number
  ): SloAlert {
    const budget = budgetFromCounts(
      this.counts(surface, this.config.windowDays * 86_400_000, nowMs),
      this.config.target
    );
    return {
      type: "indexer.slo_alert",
      event,
      renotify,
      alert_id: incidentId,
      surface,
      tier: tier.name,
      severity: tier.severity,
      target: this.config.target,
      burn_rate: {
        long: long.burnRate === null ? null : round3(long.burnRate),
        short: short.burnRate === null ? null : round3(short.burnRate),
        threshold: tier.burnRate,
      },
      windows_seconds: { long: tier.longWindowMs / 1000, short: tier.shortWindowMs / 1000 },
      budget_remaining_ratio: budget.remainingRatio === null ? null : round3(budget.remainingRatio),
      lag_seconds: round3(Math.max(0, reading.lagSeconds)),
      threshold_seconds: this.config.thresholdsSeconds[surface],
      as_of_ledger: reading.asOfLedger,
      cause: reading.cause,
      clock_skew_seconds: round3(reading.clockSkewSeconds ?? 0),
      detail: reading.detail ?? {},
      alert_delivery: this.sources.alertDelivery(),
      runbook: "docs/RUNBOOK.md#indexer-lag-slo-burn-rate-alerts-828",
      at: new Date(nowMs).toISOString(),
    };
  }

  private deliver(alert: SloAlert): { queued: number; error: string | null } {
    try {
      return { queued: this.sink(alert), error: null };
    } catch (error) {
      // A broken alert path must not take sampling down; the failure is
      // recorded on the incident and surfaced by the status endpoint.
      console.error("[indexer] SLO alert delivery failed:", error);
      return { queued: 0, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private saveState(surface: SloSurface, tier: string, row: Omit<AlertStateRow, "surface" | "tier">): void {
    this.db
      .prepare(
        `INSERT INTO slo_alert_state
           (surface, tier, state, incident_id, first_fired_ms, last_notified_ms, last_burn, delivery_queued, delivery_error, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(surface, tier) DO UPDATE SET
           state = excluded.state, incident_id = excluded.incident_id,
           first_fired_ms = excluded.first_fired_ms, last_notified_ms = excluded.last_notified_ms,
           last_burn = excluded.last_burn, delivery_queued = excluded.delivery_queued,
           delivery_error = excluded.delivery_error, updated_ms = excluded.updated_ms`
      )
      .run(
        surface,
        tier,
        row.state,
        row.incident_id,
        row.first_fired_ms,
        row.last_notified_ms,
        row.last_burn,
        row.delivery_queued,
        row.delivery_error,
        row.updated_ms
      );
  }

  /** Per-surface burn/budget/freshness plus alert-path health (GET /api/slo/status). */
  status(nowMs: number = this.now()): Record<string, unknown> {
    const suppression = this.suppressionAt(nowMs);
    const surfaces: Record<string, unknown> = {};
    for (const surface of SLO_SURFACES) {
      const freshness = this.freshness(surface, nowMs);
      const budgetCounts = this.counts(surface, this.config.windowDays * 86_400_000, nowMs);
      const budget = budgetFromCounts(budgetCounts, this.config.target);
      const tiers: Record<string, unknown> = {};
      for (const tier of this.config.tiers) {
        const long = burnFromCounts(
          this.counts(surface, tier.longWindowMs, nowMs),
          this.config.target,
          this.config.minSamples
        );
        const short = burnFromCounts(
          this.counts(surface, tier.shortWindowMs, nowMs),
          this.config.target,
          this.config.minSamples
        );
        const state = this.alertState(surface, tier.name);
        tiers[tier.name] = {
          severity: tier.severity,
          burn_threshold: tier.burnRate,
          windows_seconds: { long: tier.longWindowMs / 1000, short: tier.shortWindowMs / 1000 },
          burn_rate: {
            long: long.burnRate === null ? null : round3(long.burnRate),
            short: short.burnRate === null ? null : round3(short.burnRate),
          },
          samples: {
            long: { total: long.total, bad: long.bad },
            short: { total: short.total, bad: short.bad },
          },
          firing: state?.state === "firing",
          alert: state
            ? {
                state: state.state,
                incident_id: state.incident_id,
                first_fired_at: state.first_fired_ms === null ? null : new Date(state.first_fired_ms).toISOString(),
                last_notified_at:
                  state.last_notified_ms === null ? null : new Date(state.last_notified_ms).toISOString(),
                delivery_queued: state.delivery_queued,
                delivery_error: state.delivery_error,
              }
            : null,
        };
      }
      surfaces[surface] = {
        freshness,
        lag_seconds: freshness.lag_seconds,
        threshold_seconds: freshness.threshold_seconds,
        stale: freshness.stale,
        as_of_ledger: freshness.as_of_ledger,
        cause: freshness.cause,
        budget: {
          window_days: this.config.windowDays,
          samples_total: budget.total,
          samples_bad: budget.bad,
          allowed_bad: round3(budget.allowedBad),
          consumed_ratio: budget.consumedRatio === null ? null : round3(budget.consumedRatio),
          remaining_ratio: budget.remainingRatio === null ? null : round3(budget.remainingRatio),
        },
        tiers,
      };
    }
    return {
      generated_at: new Date(nowMs).toISOString(),
      enabled: this.config.enabled,
      target: this.config.target,
      window_days: this.config.windowDays,
      sample_interval_ms: this.config.sampleIntervalMs,
      retention_days: this.config.retentionDays,
      suppressed: suppression
        ? {
            active: true,
            reason: suppression.reason,
            until: suppression.untilMs === null ? null : new Date(suppression.untilMs).toISOString(),
          }
        : { active: false, reason: null, until: null },
      definitions: {
        ingestion:
          "seconds the indexed-through ledger trails the RPC tip (ledger delta x ledger_seconds); wall-clock age of the newest journalled ledger close when no RPC endpoint answers",
        analytics:
          "worst materialized-view staleness: seconds since the watermark event while unfolded journal rows wait; 0 when every view has folded the journal tip",
        webhook:
          "age of the oldest undelivered outbox intent or pending webhook delivery, whichever is older",
        good_sample: "lag_seconds <= the surface threshold_seconds",
        burn_rate: "bad-sample ratio in the window divided by (1 - target); 1 burns the budget exactly on schedule",
        excluded_samples:
          "samples during maintenance, restart grace, backfill or clock skew are recorded but excluded from burn/budget",
      },
      surfaces,
      // The alert path itself: if this queue lags or dead-letters, pages are
      // not reaching anyone even though incidents are firing above.
      alert_delivery: this.sources.alertDelivery(),
    };
  }

  /** Prometheus exposition, in the hand-rolled style of the other surfaces. */
  renderMetrics(nowMs: number = this.now()): string {
    const lines: string[] = [];
    const push = (help: string, name: string, samples: Array<[string, number]>) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
      for (const [labels, value] of samples) lines.push(`${name}{${labels}} ${value}`);
    };
    const lag: Array<[string, number]> = [];
    const stale: Array<[string, number]> = [];
    const burn: Array<[string, number]> = [];
    const budgetRemaining: Array<[string, number]> = [];
    const firing: Array<[string, number]> = [];
    for (const surface of SLO_SURFACES) {
      const freshness = this.freshness(surface, nowMs);
      lag.push([`surface="${surface}"`, freshness.lag_seconds]);
      stale.push([`surface="${surface}"`, freshness.stale ? 1 : 0]);
      const budget = budgetFromCounts(
        this.counts(surface, this.config.windowDays * 86_400_000, nowMs),
        this.config.target
      );
      if (budget.remainingRatio !== null) {
        budgetRemaining.push([`surface="${surface}"`, round3(budget.remainingRatio)]);
      }
      for (const tier of this.config.tiers) {
        for (const [windowName, windowMs] of [
          ["long", tier.longWindowMs],
          ["short", tier.shortWindowMs],
        ] as const) {
          const result = burnFromCounts(
            this.counts(surface, windowMs, nowMs),
            this.config.target,
            this.config.minSamples
          );
          if (result.burnRate !== null) {
            burn.push([`surface="${surface}",tier="${tier.name}",window="${windowName}"`, round3(result.burnRate)]);
          }
        }
        firing.push([
          `surface="${surface}",tier="${tier.name}"`,
          this.alertState(surface, tier.name)?.state === "firing" ? 1 : 0,
        ]);
      }
    }
    push("Current lag per SLO surface in seconds.", "streampay_slo_lag_seconds", lag);
    push("1 when a surface's lag exceeds its SLO threshold.", "streampay_slo_stale", stale);
    push("Multi-window burn rate per surface/tier/window.", "streampay_slo_burn_rate", burn);
    push("Error-budget remaining ratio over the SLO window (1 = full).", "streampay_slo_budget_remaining_ratio", budgetRemaining);
    push("1 when a burn-rate alert tier is firing.", "streampay_slo_alert_firing", firing);
    const delivery = this.sources.alertDelivery();
    push("Oldest pending alert-path outbox intent age in seconds.", "streampay_slo_alert_delivery_lag_seconds", [
      [`queue="outbox"`, delivery.outbox.oldest_pending_age_seconds],
      [`queue="webhook"`, delivery.webhooks.oldest_pending_age_seconds],
    ]);
    push("Dead-lettered alert-path deliveries awaiting operator action.", "streampay_slo_alert_delivery_dead", [
      [`queue="outbox"`, delivery.outbox.dead],
      [`queue="webhook"`, delivery.webhooks.dead_letter],
    ]);
    return `${lines.join("\n")}\n`;
  }
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}
