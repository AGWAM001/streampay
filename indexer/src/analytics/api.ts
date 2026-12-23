import { timingSafeEqual } from "node:crypto";
import type express from "express";
import type { Keypair } from "@stellar/stellar-sdk";
import { sanitizeError } from "../privacy.js";
import type { AnalyticsMetrics } from "./metrics.js";
import type { AnalyticsRefresher } from "./refresh.js";
import { generateStatementBundle, StatementError } from "./statement.js";
import type { AnalyticsStore } from "./store.js";
import { PAYROLL_EXPORT_SCHEMA, PayrollError, type PayrollAnalytics } from "./payroll-runs.js";
import {
  COHORT_EXPORT_SCHEMA,
  COHORT_GRANULARITIES,
  COHORT_KINDS,
  DEFAULT_COHORT_PERIODS,
  MAX_COHORT_PERIODS,
  VIEW_HELP,
  type CohortFunnelData,
  type CohortGranularity,
  type CohortKind,
  type CohortRetentionData,
  type ReadGate,
  type ViewName,
} from "./types.js";

/** Signing and tenant-ownership configuration for auditable statements (#829). */
export interface StatementsApiConfig {
  /** Ed25519 operator key; publish its public key for offline verifiers to pin. */
  signer: Keypair;
  /** Stellar address -> tenant id; tenant API keys may only read their own addresses. */
  addressOwners?: Record<string, string>;
}

export interface AnalyticsApiConfig {
  refresher: AnalyticsRefresher;
  metrics: AnalyticsMetrics;
  /** The tables exist either way; this switches the operational surface. */
  enabled?: boolean;
  /** Bearer token required by every analytics route when configured. */
  apiToken?: string;
  /** Per-client fixed-window budget for rebuild and refresh requests. */
  mutationRateLimitPerSecond?: number;
  /** Exact reverse-proxy depth used to derive the rate-limit client address. */
  trustProxyHops?: number;
  /** Signed accrual statement export (#829); absent answers 503. */
  statements?: StatementsApiConfig;
  /** Payroll analytics layer (#824); absent answers 503 for payroll routes. */
  payroll?: PayrollAnalytics;
  /** Stellar address -> tenant id for sender-scoped payroll authorisation. */
  addressOwners?: Record<string, string>;
}

const MAX_FORECAST_POINTS = 10_000;

class RouteError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function queryInt(raw: unknown, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new RouteError(400, `${name} must be a non-negative safe integer`);
  }
  return Number(raw);
}

function queryText(raw: unknown, name: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > 128) {
    throw new RouteError(400, `${name} must be a non-empty string of at most 128 characters`);
  }
  return raw.trim();
}

function parseGranularity(raw: unknown): CohortGranularity {
  const value = raw === undefined ? "week" : raw;
  if (typeof value !== "string" || !(COHORT_GRANULARITIES as readonly string[]).includes(value)) {
    throw new RouteError(400, "granularity must be week or month");
  }
  return value as CohortGranularity;
}

function parseKind(raw: unknown): CohortKind | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !(COHORT_KINDS as readonly string[]).includes(raw)) {
    throw new RouteError(400, "kind must be sender, recipient or stream");
  }
  return raw as CohortKind;
}

function parseFormat(raw: unknown): "json" | "csv" {
  if (raw === undefined) return "json";
  if (raw !== "json" && raw !== "csv") {
    throw new RouteError(400, "format must be json or csv");
  }
  return raw;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = typeof value === "boolean" ? (value ? "true" : "false") : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(columns: string[], rows: Array<Record<string, unknown>>): string {
  const lines = [columns.join(",")];
  for (const row of rows) lines.push(columns.map((column) => csvCell(row[column])).join(","));
  return `${lines.join("\n")}\n`;
}

const RETENTION_CSV_COLUMNS = [
  "schema_version", "granularity", "kind", "token", "cohort_start_ms", "period_index",
  "cohort_size", "active_count", "claiming_count", "active_rate", "claiming_rate",
  "partial_period", "suppressed",
];

const FUNNEL_CSV_COLUMNS = [
  "schema_version", "granularity", "token", "cohort_start_ms", "cohort_size", "streams_created",
  "streams_first_claimed", "streams_completed", "streams_cancelled", "streams_expired", "streams_active",
  "conversion_created_to_first_claim", "conversion_first_claim_to_completed", "completion_rate",
  "cancellation_rate", "median_time_to_first_claim_ms", "partial_period", "suppressed",
];

function retentionCsv(data: CohortRetentionData): string {
  return toCsv(
    RETENTION_CSV_COLUMNS,
    data.rows.map((row) => ({ schema_version: data.schema_version, ...row })),
  );
}

function funnelCsv(data: CohortFunnelData): string {
  return toCsv(
    FUNNEL_CSV_COLUMNS,
    data.rows.map((row) => ({ schema_version: data.schema_version, ...row })),
  );
}

function readGate(req: express.Request): ReadGate {
  return {
    minLedger: queryInt(req.query["min_ledger"], "min_ledger"),
    maxLagEvents: queryInt(req.query["max_lag_events"], "max_lag_events"),
    waitMs: queryInt(req.query["wait_ms"], "wait_ms"),
  };
}

/** BigInt amounts cross the wire as decimal strings, never IEEE-754 numbers. */
function sendJson(res: express.Response, status: number, body: unknown): express.Response {
  return res
    .status(status)
    .type("application/json")
    .send(JSON.stringify(body, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)));
}

/** Freshness contract field (#828), mirroring the X-Streampay-* headers. */
function freshnessField(staleness: { watermark_ledger: number; lag_ms: number; lag_events: number; slo_ms: number; in_slo: boolean }) {
  return {
    surface: "analytics" as const,
    as_of_ledger: staleness.watermark_ledger,
    // Caught up with the journal tip is fresh however old the last event is.
    lag_seconds: staleness.lag_events === 0 ? 0 : staleness.lag_ms / 1000,
    threshold_seconds: staleness.slo_ms / 1000,
    stale: !staleness.in_slo,
  };
}

async function serveGated<T>(
  res: express.Response,
  store: AnalyticsStore,
  metrics: AnalyticsMetrics,
  view: ViewName,
  gate: ReadGate,
  read: () => T
): Promise<express.Response> {
  const result = await store.readGated(view, gate, read);
  metrics.observeGate(result.ok ? "served" : "waited_out", result.waited_ms);
  if (!result.ok) {
    return sendJson(res, 503, {
      code: "stale_view",
      error: "the requested view did not reach the required freshness before the wait expired",
      view,
      staleness: result.staleness,
      freshness: freshnessField(result.staleness),
      waited_ms: result.waited_ms,
    });
  }
  return sendJson(res, 200, {
    view,
    data: result.data,
    staleness: result.staleness,
    freshness: freshnessField(result.staleness),
    waited_ms: result.waited_ms,
  });
}

async function serveCohort<T>(
  res: express.Response,
  store: AnalyticsStore,
  metrics: AnalyticsMetrics,
  view: ViewName,
  gate: ReadGate,
  format: "json" | "csv",
  filename: string,
  read: () => T,
  csv: (data: T) => string,
): Promise<express.Response> {
  const result = await store.readGated(view, gate, read);
  metrics.observeGate(result.ok ? "served" : "waited_out", result.waited_ms);
  if (!result.ok) {
    return sendJson(res, 503, {
      code: "stale_view",
      error: "the requested view did not reach the required freshness before the wait expired",
      view,
      staleness: result.staleness,
      freshness: freshnessField(result.staleness),
      waited_ms: result.waited_ms,
    });
  }
  const data = result.data as T;
  if (format === "csv") {
    res.status(200);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}.csv"`);
    res.setHeader("X-Analytics-Schema", COHORT_EXPORT_SCHEMA);
    return res.send(csv(data));
  }
  return sendJson(res, 200, {
    view,
    data,
    staleness: result.staleness,
    freshness: freshnessField(result.staleness),
    waited_ms: result.waited_ms,
  });
}

/** Register the materialized-view and recovery surface. */
export function registerAnalyticsRoutes(app: express.Express, store: AnalyticsStore, api: AnalyticsApiConfig): void {
  const enabled = api.enabled !== false;
  const disabled = (res: express.Response): express.Response | null =>
    enabled ? null : sendJson(res, 503, { code: "analytics_disabled", error: "materialized analytics are disabled" });

  const mutationCounts = new Map<string, { startedMs: number; count: number }>();
  const mutationLimit = Math.max(1, Math.floor(api.mutationRateLimitPerSecond ?? 5));
  const allowMutation = (req: express.Request): boolean => {
    const now = Date.now();
    for (const [key, entry] of mutationCounts) {
      if (now - entry.startedMs >= 1000) mutationCounts.delete(key);
    }
    const key = req.ip ?? req.socket.remoteAddress ?? "unknown";
    const entry = mutationCounts.get(key);
    if (!entry) {
      if (mutationCounts.size >= 1024) return false;
      mutationCounts.set(key, { startedMs: now, count: 1 });
      return true;
    }
    if (entry.count >= mutationLimit) return false;
    entry.count += 1;
    return true;
  };
  const authorize = (req: express.Request, res: express.Response): boolean => {
    // An API key carrying an analytics scope (#811) has already been
    // checked against the route's required scope by the middleware —
    // analytics:read for reads, analytics:admin for rebuild/refresh; the
    // bearer token below is the legacy migration path.
    if (
      req.apiKeyPrincipal?.scopes.includes("analytics:read") ||
      req.apiKeyPrincipal?.scopes.includes("analytics:admin")
    ) {
      return true;
    }
    if (!api.apiToken) return true;
    const header = req.headers.authorization;
    const supplied = header?.startsWith("Bearer ") ? header.slice(7) : "";
    const expected = Buffer.from(api.apiToken);
    const actual = Buffer.from(supplied);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      sendJson(res, 401, { code: "unauthorized", error: "a valid analytics bearer token is required" });
      return false;
    }
    return true;
  };
  const route =
    (handler: (req: express.Request, res: express.Response) => unknown | Promise<unknown>, mutation = false) =>
    (req: express.Request, res: express.Response): void => {
      if (!authorize(req, res)) return;
      if (mutation && !allowMutation(req)) {
        sendJson(res, 429, { code: "rate_limited", error: "analytics mutation rate limit exceeded" });
        return;
      }
      void Promise.resolve()
        .then(() => handler(req, res))
        .catch((err: unknown) => {
          if (err instanceof RouteError) {
            res.status(err.status).json({ error: err.message });
            return;
          }
          if (err instanceof PayrollError) {
            const status = err.code === "run_not_found" || err.code === "centre_not_found" || err.code === "stream_not_found"
              ? 404
              : err.code === "stream_not_owned"
                ? 403
                : err.code === "duplicate"
                  ? 409
                  : 400;
            res.status(status).json({ error: err.message, code: err.code });
            return;
          }
          res.status(500).json({ error: sanitizeError(err), code: "internal_error" });
        });
    };

  app.get(
    "/api/analytics/views",
    route((_req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const snapshot = store.snapshot();
      const worst = snapshot.views.reduce((a, b) => (b.staleness.lag_ms > a.staleness.lag_ms ? b : a));
      return sendJson(res, 200, {
        ...snapshot,
        freshness: freshnessField(worst.staleness),
        views: snapshot.views.map((entry) => ({ ...entry, help: VIEW_HELP[entry.view] })),
      });
    })
  );

  app.get(
    "/api/analytics/addresses/:address",
    route(async (req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const address = String(req.params.address ?? "");
      if (!/^[GCB][A-Z2-7]{55}$/.test(address)) throw new RouteError(400, "invalid Stellar address");
      const role = queryText(req.query["role"], "role");
      if (role !== undefined && role !== "sender" && role !== "recipient" && role !== "refund") {
        throw new RouteError(400, "role must be sender, recipient or refund");
      }
      const token = queryText(req.query["token"], "token");
      const gate = readGate(req);
      return serveGated(res, store, api.metrics, "address_totals", gate, () => store.readAddress(address, { role, token }));
    })
  );

  app.get(
    "/api/analytics/assets",
    route(async (req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const token = queryText(req.query["token"], "token");
      const gate = readGate(req);
      return serveGated(res, store, api.metrics, "asset_totals", gate, () => store.readAsset(token));
    })
  );


  app.get(
    "/api/analytics/assets/aggregates",
    route(async (req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const token = queryText(req.query["token"], "token");
      const requestedFromMs = queryInt(req.query["from_ms"], "from_ms");
      const requestedToMs = queryInt(req.query["to_ms"], "to_ms");
      if (requestedFromMs !== undefined && requestedToMs !== undefined && requestedFromMs > requestedToMs) {
        throw new RouteError(400, "from_ms must not exceed to_ms");
      }
      // A bounded window: at most a year of buckets per asset, so a single
      // request cannot force an unbounded scan. The cap is enforced for
      // every request shape: a lone from_ms resolves to_ms to now, a lone
      // to_ms resolves from_ms to one maximum window before it, and only a
      // request with neither bound is all-time. Resolved bounds are echoed
      // in the response window.
      const MAX_WINDOW_MS = 366 * 24 * 60 * 60 * 1000;
      let fromMs = requestedFromMs;
      let toMs = requestedToMs;
      if (fromMs !== undefined && toMs === undefined) toMs = Date.now();
      if (toMs !== undefined && fromMs === undefined) fromMs = Math.max(0, toMs - MAX_WINDOW_MS);
      if (fromMs !== undefined && toMs !== undefined && toMs - fromMs > MAX_WINDOW_MS) {
        throw new RouteError(400, "window must span at most 366 days");
      }
      const gate = readGate(req);
      return serveGated(res, store, api.metrics, "accrual_buckets", gate, () => ({
        window: {
          from_ms: fromMs ?? null,
          to_ms: toMs ?? null,
          bucket_ms: store.config.bucketMs,
        },
        assets: store.readAssetAggregates({ token, fromMs, toMs }),
      }));
    })
  );

  app.get(
    "/api/analytics/templates",
    route(async (req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const templateId = queryInt(req.query["template_id"], "template_id");
      const templateVersion = queryInt(req.query["template_version"], "template_version");
      const token = queryText(req.query["token"], "token");
      const gate = readGate(req);
      return serveGated(res, store, api.metrics, "template_totals", gate, () =>
        store.readTemplates({ templateId, templateVersion, token })
      );
    })
  );

  app.get(
    "/api/analytics/accrual",
    route(async (req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const token = queryText(req.query["token"], "token");
      const fromMs = queryInt(req.query["from_ms"], "from_ms");
      const toMs = queryInt(req.query["to_ms"], "to_ms");
      if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
        throw new RouteError(400, "from_ms must not exceed to_ms");
      }
      const limit = queryInt(req.query["limit"], "limit") ?? 500;
      if (limit < 1 || limit > 10_000) throw new RouteError(400, "limit must be between 1 and 10000");
      const gate = readGate(req);
      return serveGated(res, store, api.metrics, "accrual_buckets", gate, () =>
        store.readBuckets({ token, fromMs, toMs, limit })
      );
    })
  );

  app.get(
    "/api/analytics/payroll-report",
    route(async (req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const token = queryText(req.query["token"], "token");
      const fromMs = queryInt(req.query["from_ms"], "from_ms");
      const toMs = queryInt(req.query["to_ms"], "to_ms");
      if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
        throw new RouteError(400, "from_ms must not exceed to_ms");
      }
      const rawPeriod = queryText(req.query["period"], "period") ?? "month";
      if (rawPeriod !== "day" && rawPeriod !== "week" && rawPeriod !== "month") {
        throw new RouteError(400, "period must be one of: day, week, month");
      }
      const gate = readGate(req);
      return serveGated(res, store, api.metrics, "accrual_buckets", gate, () =>
        store.readPayrollReport({ token, fromMs, toMs, period: rawPeriod })
      );
    })
  );

  app.get(
    "/api/analytics/forecast",
    route(async (req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const token = queryText(req.query["token"], "token");
      if (!token) throw new RouteError(400, "token is required");
      const atMs = queryInt(req.query["at_ms"], "at_ms") ?? Date.now();
      const horizonMs = queryInt(req.query["horizon_ms"], "horizon_ms") ?? 3_600_000;
      if (horizonMs < 1) throw new RouteError(400, "horizon_ms must be positive");
      if (!Number.isSafeInteger(atMs + horizonMs)) throw new RouteError(400, "at_ms + horizon_ms exceeds the safe integer range");
      const bucketMs = store.config.bucketMs;
      const points = Math.ceil((horizonMs + (atMs % bucketMs)) / bucketMs);
      if (points > MAX_FORECAST_POINTS) throw new RouteError(400, `forecast would produce more than ${MAX_FORECAST_POINTS} points`);
      const gate = readGate(req);
      return serveGated(res, store, api.metrics, "rate_ladder", gate, () =>
        store.forecast({ token, atMs, horizonMs })
      );
    })
  );

  app.get(
    "/api/analytics/statements/:address",
    route(async (req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const statements = api.statements;
      if (!statements) {
        return sendJson(res, 503, {
          code: "statement_export_not_configured",
          error: "statement export is not configured: set STATEMENT_SIGNER_SECRET (or AUDIT_SIGNER_SECRET)",
        });
      }
      const address = String(req.params.address ?? "");
      if (!/^[GCB][A-Z2-7]{55}$/.test(address)) throw new RouteError(400, "invalid Stellar address");
      // Authorisation: tenant API keys may read only addresses their tenant
      // owns; operator keys and legacy deployment tokens are deployment-wide.
      const principal = req.apiKeyPrincipal;
      if (principal && !principal.legacy && !principal.scopes.includes("operator:admin")) {
        const owner = statements.addressOwners?.[address] ?? null;
        if (owner === null || owner !== principal.tenantId) {
          return sendJson(res, 403, {
            code: "address_not_authorised",
            error: "this API key is not authorised to read statements for this address",
          });
        }
      }
      const fromMs = queryInt(req.query["from_ms"], "from_ms");
      const toMs = queryInt(req.query["to_ms"], "to_ms");
      if (fromMs === undefined || toMs === undefined) {
        throw new RouteError(400, "from_ms and to_ms are required");
      }
      if (fromMs > toMs) throw new RouteError(400, "from_ms must not exceed to_ms");
      const token = queryText(req.query["token"], "token");
      const streamId = queryText(req.query["stream_id"], "stream_id");
      if (streamId !== undefined && !/^\d+$/.test(streamId)) {
        throw new RouteError(400, "stream_id must be an unsigned integer");
      }
      const format = req.query["format"] === undefined ? "json" : String(req.query["format"]);
      if (!["json", "statement", "csv", "manifest"].includes(format)) {
        throw new RouteError(400, "format must be json, statement, csv or manifest");
      }
      let bundle;
      try {
        bundle = generateStatementBundle({
          journal: store.statementJournal(),
          address,
          fromMs,
          toMs,
          token: token ?? null,
          streamId: streamId ?? null,
          signer: statements.signer,
        });
      } catch (err) {
        if (err instanceof StatementError) {
          if (err.code === "stream_not_authorised") {
            return sendJson(res, 403, { code: err.code, error: err.message });
          }
          throw new RouteError(400, err.message);
        }
        throw err;
      }
      res.setHeader("x-statement-signer", bundle.manifest.signer_public_key);
      res.setHeader("x-statement-as-of-ledger", String(bundle.manifest.as_of.ledger));
      if (format === "manifest") return sendJson(res, 200, bundle.manifest);
      if (format === "csv") {
        res.setHeader("content-type", "text/csv; charset=utf-8");
        return res.send(bundle.files["detail.csv"]);
      }
      if (format === "statement") {
        return res.status(200).type("application/json").send(bundle.files["statement.json"]);
      }
      return sendJson(res, 200, bundle);
    })
  );

  app.get(
    "/api/analytics/cohorts/retention",
    route(async (req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const granularity = parseGranularity(req.query["granularity"]);
      const token = queryText(req.query["token"], "token");
      const kind = parseKind(req.query["kind"]);
      const periods = queryInt(req.query["periods"], "periods") ?? DEFAULT_COHORT_PERIODS;
      if (periods < 1 || periods > MAX_COHORT_PERIODS) {
        throw new RouteError(400, `periods must be between 1 and ${MAX_COHORT_PERIODS}`);
      }
      const format = parseFormat(req.query["format"]);
      const gate = readGate(req);
      return serveCohort(
        res,
        store,
        api.metrics,
        "cohort_retention",
        gate,
        format,
        `cohort-retention-${granularity}`,
        () => store.readCohortRetention({ granularity, token, kind, periods }),
        retentionCsv,
      );
    })
  );

  app.get(
    "/api/analytics/cohorts/funnel",
    route(async (req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const granularity = parseGranularity(req.query["granularity"]);
      const token = queryText(req.query["token"], "token");
      const format = parseFormat(req.query["format"]);
      const gate = readGate(req);
      return serveCohort(
        res,
        store,
        api.metrics,
        "cohort_funnel",
        gate,
        format,
        `cohort-funnel-${granularity}`,
        () => store.readCohortFunnel({ granularity, token }),
        funnelCsv,
      );
    })
  );

  app.post(
    "/api/analytics/rebuild",
    route((req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const reason = typeof req.body?.reason === "string" && req.body.reason.trim() !== ""
        ? req.body.reason.trim().slice(0, 200)
        : "manual";
      return sendJson(res, 200, store.rebuild(reason));
    }, true)
  );

  app.post(
    "/api/analytics/refresh",
    route((_req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      return sendJson(res, 200, api.refresher.tick());
    }, true)
  );

  app.get(
    "/api/analytics/refresh/stats",
    route((_req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      return sendJson(res, 200, { ...store.stats(), worker: api.refresher.stats() });
    })
  );

  // ── Payroll analytics (#824) ───────────────────────────────────────────────
  // Every route is sender-scoped. Mapping metadata is API-managed and
  // off-chain; amounts stay decimal strings and are never summed across tokens.
  const payroll = api.payroll;
  const payrollDisabled = (res: express.Response): express.Response | null => {
    const unavailable = disabled(res);
    if (unavailable) return unavailable;
    if (!payroll) {
      return sendJson(res, 503, { code: "payroll_analytics_unavailable", error: "payroll analytics is not configured" });
    }
    return null;
  };
  const owners = api.addressOwners ?? api.statements?.addressOwners;
  const payrollAddressAllowed = (req: express.Request, address: string): boolean => {
    const principal = req.apiKeyPrincipal;
    if (!principal || principal.legacy || principal.scopes.includes("operator:admin")) return true;
    return owners?.[address] === principal.tenantId;
  };
  const payrollSender = (req: express.Request, raw: unknown, res: express.Response): string | null => {
    if (typeof raw !== "string" || raw.trim() === "" || raw.trim().length > 128) {
      throw new RouteError(400, "sender is required");
    }
    const sender = raw.trim();
    if (!payrollAddressAllowed(req, sender)) {
      sendJson(res, 403, {
        code: "address_not_authorised",
        error: "this API key is not authorised to read this sender's payroll analytics",
      });
      return null;
    }
    return sender;
  };
  const payrollPeriod = (req: express.Request, res: express.Response): { sender: string; fromMs: number; toMs: number } | null => {
    const sender = payrollSender(req, req.query["sender"], res);
    if (sender === null) return null;
    const fromMs = queryInt(req.query["from_ms"], "from_ms");
    const toMs = queryInt(req.query["to_ms"], "to_ms");
    if (fromMs === undefined || toMs === undefined) {
      throw new RouteError(400, "from_ms and to_ms are required");
    }
    if (fromMs > toMs) throw new RouteError(400, "from_ms must not exceed to_ms");
    return { sender, fromMs, toMs };
  };

  app.get(
    "/api/analytics/payroll/runs",
    route((req, res) => {
      const unavailable = payrollDisabled(res);
      if (unavailable) return unavailable;
      const sender = payrollSender(req, req.query["sender"], res);
      if (sender === null) return undefined;
      const runs = payroll!.listRuns(sender, {
        limit: queryInt(req.query["limit"], "limit"),
        offset: queryInt(req.query["offset"], "offset"),
      });
      return sendJson(res, 200, { sender, runs, watermark: payroll!.watermark() });
    })
  );

  app.post(
    "/api/analytics/payroll/runs",
    route((req, res) => {
      const unavailable = payrollDisabled(res);
      if (unavailable) return unavailable;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sender = payrollSender(req, body["sender"], res);
      if (sender === null) return undefined;
      const run = payroll!.createRun({
        sender,
        name: String(body["name"] ?? ""),
        description: typeof body["description"] === "string" ? body["description"] : null,
        id: typeof body["id"] === "string" ? body["id"] : undefined,
      });
      return sendJson(res, 201, { run, watermark: payroll!.watermark() });
    }, true)
  );

  app.get(
    "/api/analytics/payroll/cost-centres",
    route((req, res) => {
      const unavailable = payrollDisabled(res);
      if (unavailable) return unavailable;
      const sender = payrollSender(req, req.query["sender"], res);
      if (sender === null) return undefined;
      const centres = payroll!.listCostCentres(sender, {
        limit: queryInt(req.query["limit"], "limit"),
        offset: queryInt(req.query["offset"], "offset"),
      });
      return sendJson(res, 200, { sender, cost_centres: centres, watermark: payroll!.watermark() });
    })
  );

  app.post(
    "/api/analytics/payroll/cost-centres",
    route((req, res) => {
      const unavailable = payrollDisabled(res);
      if (unavailable) return unavailable;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sender = payrollSender(req, body["sender"], res);
      if (sender === null) return undefined;
      const centre = payroll!.createCostCentre({
        sender,
        code: String(body["code"] ?? ""),
        name: String(body["name"] ?? ""),
        id: typeof body["id"] === "string" ? body["id"] : undefined,
      });
      return sendJson(res, 201, { cost_centre: centre, watermark: payroll!.watermark() });
    }, true)
  );

  app.get(
    "/api/analytics/payroll/assignments",
    route((req, res) => {
      const unavailable = payrollDisabled(res);
      if (unavailable) return unavailable;
      const sender = payrollSender(req, req.query["sender"], res);
      if (sender === null) return undefined;
      const assignments = payroll!.listAssignments(sender, {
        streamId: queryText(req.query["stream_id"], "stream_id"),
        runId: queryText(req.query["run_id"], "run_id"),
        costCentreId: queryText(req.query["cost_centre_id"], "cost_centre_id"),
        limit: queryInt(req.query["limit"], "limit"),
        offset: queryInt(req.query["offset"], "offset"),
      });
      return sendJson(res, 200, { sender, assignments, watermark: payroll!.watermark() });
    })
  );

  app.post(
    "/api/analytics/payroll/assignments",
    route((req, res) => {
      const unavailable = payrollDisabled(res);
      if (unavailable) return unavailable;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sender = payrollSender(req, body["sender"], res);
      if (sender === null) return undefined;
      const effectiveFromMs = body["effective_from_ms"];
      if (typeof effectiveFromMs !== "number") {
        throw new RouteError(400, "effective_from_ms is required and must be a number");
      }
      const assignment = payroll!.assignStream({
        sender,
        streamId: String(body["stream_id"] ?? ""),
        runId: String(body["run_id"] ?? ""),
        costCentreId: typeof body["cost_centre_id"] === "string" ? body["cost_centre_id"] : null,
        effectiveFromMs,
      });
      return sendJson(res, 201, { assignment, watermark: payroll!.watermark() });
    }, true)
  );

  app.get(
    "/api/analytics/payroll/runs/:id/summary",
    route((req, res) => {
      const unavailable = payrollDisabled(res);
      if (unavailable) return unavailable;
      const period = payrollPeriod(req, res);
      if (period === null) return undefined;
      const summary = payroll!.runSummary({
        ...period,
        runId: String(req.params.id ?? ""),
        token: queryText(req.query["token"], "token"),
      });
      const format = parseFormat(req.query["format"]);
      if (format === "csv") {
        res.status(200);
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="payroll-run-${summary.run_id}.csv"`);
        res.setHeader("X-Analytics-Schema", PAYROLL_EXPORT_SCHEMA);
        return res.send(payroll!.runSummaryCsv(summary));
      }
      return sendJson(res, 200, payroll!.runSummaryExport(summary));
    })
  );

  app.get(
    "/api/analytics/payroll/runs/:id/forecast-actual",
    route((req, res) => {
      const unavailable = payrollDisabled(res);
      if (unavailable) return unavailable;
      const period = payrollPeriod(req, res);
      if (period === null) return undefined;
      return sendJson(
        res,
        200,
        payroll!.forecastVsActual({ ...period, runId: String(req.params.id ?? "") })
      );
    })
  );

  app.get(
    "/api/analytics/payroll/centres",
    route((req, res) => {
      const unavailable = payrollDisabled(res);
      if (unavailable) return unavailable;
      const period = payrollPeriod(req, res);
      if (period === null) return undefined;
      return sendJson(
        res,
        200,
        payroll!.centreBreakdown({
          ...period,
          runId: queryText(req.query["run_id"], "run_id"),
          costCentreId: queryText(req.query["cost_centre_id"], "cost_centre_id"),
          token: queryText(req.query["token"], "token"),
        })
      );
    })
  );
}
