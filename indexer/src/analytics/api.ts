import { timingSafeEqual } from "node:crypto";
import type express from "express";
import type { Keypair } from "@stellar/stellar-sdk";
import { sanitizeError } from "../privacy.js";
import type { AnalyticsMetrics } from "./metrics.js";
import type { AnalyticsRefresher } from "./refresh.js";
import { generateStatementBundle, StatementError } from "./statement.js";
import type { AnalyticsStore } from "./store.js";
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
      waited_ms: result.waited_ms,
    });
  }
  return sendJson(res, 200, { view, data: result.data, staleness: result.staleness, waited_ms: result.waited_ms });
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
  return sendJson(res, 200, { view, data, staleness: result.staleness, waited_ms: result.waited_ms });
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
          res.status(500).json({ error: sanitizeError(err), code: "internal_error" });
        });
    };

  app.get(
    "/api/analytics/views",
    route((_req, res) => {
      const unavailable = disabled(res);
      if (unavailable) return unavailable;
      const snapshot = store.snapshot();
      return sendJson(res, 200, {
        ...snapshot,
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
}
