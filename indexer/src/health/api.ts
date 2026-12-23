/**
 * HTTP surface for stream health scoring (issue #825).
 *
 * Reads are tenant/address-authorised: a scoped API key may only read scores
 * for addresses its tenant owns (`addressOwners`), while operator keys and a
 * deployment without key enforcement can read across senders. Mutations
 * (rule management, recompute) are operator-only under scoped API keys.
 */
import { timingSafeEqual } from "node:crypto";
import type express from "express";
import { sanitizeError } from "../privacy.js";
import {
  HEALTH_BANDS,
  HealthRuleError,
  type HealthAlertMetric,
  type HealthAlertOperator,
  type HealthBand,
  type HealthService,
} from "./store.js";

export interface HealthApiConfig {
  health: HealthService;
  /** Legacy bearer token required when scoped API keys are not in use. */
  apiToken?: string;
  defaultTenantId?: string;
  /** Stellar address -> tenant id; scoped keys may only read their own addresses. */
  addressOwners?: Record<string, string>;
}

class RouteError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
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

function sendJson(res: express.Response, status: number, body: unknown): express.Response {
  return res
    .status(status)
    .type("application/json")
    .send(JSON.stringify(body, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)));
}

export function registerHealthRoutes(app: express.Express, api: HealthApiConfig): void {
  const authorize = (req: express.Request, res: express.Response, mutation: boolean): boolean => {
    const principal = req.apiKeyPrincipal;
    if (principal) {
      const operator = principal.legacy || principal.scopes.includes("operator:admin");
      if (mutation && !operator) {
        sendJson(res, 403, { code: "forbidden", error: "this health mutation requires an operator key" });
        return false;
      }
      if (!mutation && !operator && !principal.scopes.includes("analytics:read") && !principal.scopes.includes("analytics:admin")) {
        sendJson(res, 403, { code: "forbidden", error: "this key has no health read scope" });
        return false;
      }
      return true;
    }
    if (!api.apiToken) return true;
    const header = req.headers.authorization;
    const supplied = header?.startsWith("Bearer ") ? header.slice(7) : "";
    const expected = Buffer.from(api.apiToken);
    const actual = Buffer.from(supplied);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      sendJson(res, 401, { code: "unauthorized", error: "a valid health bearer token is required" });
      return false;
    }
    return true;
  };

  const isOperator = (req: express.Request): boolean => {
    const principal = req.apiKeyPrincipal;
    if (!principal) return true;
    return principal.legacy || principal.scopes.includes("operator:admin");
  };

  const addressAllowed = (req: express.Request, address: string): boolean => {
    if (isOperator(req)) return true;
    const principal = req.apiKeyPrincipal!;
    return api.addressOwners?.[address] === principal.tenantId;
  };

  const ensureSender = (req: express.Request, res: express.Response, sender: string): boolean => {
    if (addressAllowed(req, sender)) return true;
    sendJson(res, 403, { code: "address_not_authorised", error: "this API key is not authorised to read this address" });
    return false;
  };

  const route =
    (handler: (req: express.Request, res: express.Response) => unknown | Promise<unknown>, mutation = false) =>
    (req: express.Request, res: express.Response): void => {
      if (!authorize(req, res, mutation)) return;
      void Promise.resolve()
        .then(() => handler(req, res))
        .catch((err: unknown) => {
          if (err instanceof RouteError) {
            sendJson(res, err.status, { code: "invalid_request", error: err.message });
            return;
          }
          if (err instanceof HealthRuleError) {
            sendJson(res, err.code === "rule_not_found" ? 404 : 400, { code: err.code, error: err.message });
            return;
          }
          sendJson(res, 500, { code: "internal_error", error: sanitizeError(err) });
        });
    };

  app.get(
    "/api/health/streams",
    route((req, res) => {
      const bandRaw = req.query["band"];
      let band: HealthBand | undefined;
      if (bandRaw !== undefined) {
        if (typeof bandRaw !== "string" || !(HEALTH_BANDS as readonly string[]).includes(bandRaw)) {
          throw new RouteError(400, `band must be one of ${HEALTH_BANDS.join(", ")}`);
        }
        band = bandRaw as HealthBand;
      }
      const sender = queryText(req.query["sender"], "sender");
      const recipient = queryText(req.query["recipient"], "recipient");
      if (sender && !ensureSender(req, res, sender)) return undefined;
      if (recipient && !ensureSender(req, res, recipient)) return undefined;
      const endingRaw = queryInt(req.query["ending_within_days"], "ending_within_days");
      const unclaimedRaw = queryText(req.query["unclaimed_above"], "unclaimed_above");
      if (unclaimedRaw !== undefined && !/^\d+$/.test(unclaimedRaw)) {
        throw new RouteError(400, "unclaimed_above must be an unsigned integer string");
      }
      return sendJson(
        res,
        200,
        api.health.listScores({
          sender,
          recipient,
          token: queryText(req.query["token"], "token"),
          band,
          endingWithinDays: endingRaw,
          unclaimedAbove: unclaimedRaw,
          limit: queryInt(req.query["limit"], "limit"),
          offset: queryInt(req.query["offset"], "offset"),
        }),
      );
    }),
  );

  app.get(
    "/api/health/streams/:id",
    route((req, res) => {
      const streamId = String(req.params.id ?? "");
      if (!/^\d+$/.test(streamId)) throw new RouteError(400, "stream id must be an unsigned integer");
      const score = api.health.getScore(streamId);
      if (!score) return sendJson(res, 404, { code: "not_found", error: "stream has no health score yet" });
      if (!isOperator(req)) {
        const principal = req.apiKeyPrincipal!;
        const owns =
          api.addressOwners?.[score.sender] === principal.tenantId ||
          api.addressOwners?.[score.recipient] === principal.tenantId;
        if (!owns) {
          return sendJson(res, 403, { code: "address_not_authorised", error: "this API key is not authorised to read this stream" });
        }
      }
      return sendJson(res, 200, { score, watermark: api.health.watermark() });
    }),
  );

  app.get(
    "/api/health/addresses/:address",
    route((req, res) => {
      const address = String(req.params.address ?? "");
      if (!/^[GCB][A-Z2-7]{55}$/.test(address)) throw new RouteError(400, "invalid Stellar address");
      if (!ensureSender(req, res, address)) return undefined;
      const roleRaw = req.query["role"];
      if (roleRaw !== undefined && roleRaw !== "sender" && roleRaw !== "recipient") {
        throw new RouteError(400, "role must be sender or recipient");
      }
      return sendJson(
        res,
        200,
        api.health.addressRollup({
          address,
          role: roleRaw as "sender" | "recipient" | undefined,
          token: queryText(req.query["token"], "token"),
          limit: queryInt(req.query["limit"], "limit"),
          offset: queryInt(req.query["offset"], "offset"),
        }),
      );
    }),
  );

  app.get(
    "/api/health/alerts/rules",
    route((req, res) => {
      const sender = queryText(req.query["sender"], "sender");
      if (!sender) throw new RouteError(400, "sender is required");
      if (!ensureSender(req, res, sender)) return undefined;
      return sendJson(res, 200, {
        rules: api.health.listAlertRules(sender, {
          limit: queryInt(req.query["limit"], "limit"),
          offset: queryInt(req.query["offset"], "offset"),
        }),
        watermark: api.health.watermark(),
      });
    }),
  );

  app.post(
    "/api/health/alerts/rules",
    route((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sender = typeof body["sender"] === "string" ? body["sender"].trim() : "";
      if (!sender) throw new RouteError(400, "sender is required");
      if (!ensureSender(req, res, sender)) return undefined;
      const rule = api.health.createAlertRule({
        tenantId:
          req.apiKeyPrincipal && !req.apiKeyPrincipal.legacy
            ? req.apiKeyPrincipal.tenantId
            : typeof body["tenant_id"] === "string"
              ? body["tenant_id"]
              : api.defaultTenantId,
        sender,
        name: String(body["name"] ?? ""),
        metric: String(body["metric"] ?? "") as HealthAlertMetric,
        operator: String(body["operator"] ?? "") as HealthAlertOperator,
        threshold: body["threshold"] as string | number,
        severity: typeof body["severity"] === "string" ? body["severity"] : undefined,
        cooldownMs: typeof body["cooldown_ms"] === "number" ? body["cooldown_ms"] : undefined,
        enabled: body["enabled"] !== false,
        id: typeof body["id"] === "string" ? body["id"] : undefined,
      });
      return sendJson(res, 201, { rule, watermark: api.health.watermark() });
    }, true),
  );

  app.post(
    "/api/health/alerts/rules/:id/enabled",
    route((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sender = typeof body["sender"] === "string" ? body["sender"].trim() : "";
      if (!sender) throw new RouteError(400, "sender is required");
      if (!ensureSender(req, res, sender)) return undefined;
      if (typeof body["enabled"] !== "boolean") throw new RouteError(400, "enabled must be a boolean");
      return sendJson(res, 200, {
        rule: api.health.setAlertRuleEnabled(sender, String(req.params.id ?? ""), body["enabled"]),
        watermark: api.health.watermark(),
      });
    }, true),
  );

  app.delete(
    "/api/health/alerts/rules/:id",
    route((req, res) => {
      const sender = queryText(req.query["sender"], "sender");
      if (!sender) throw new RouteError(400, "sender is required");
      if (!ensureSender(req, res, sender)) return undefined;
      api.health.deleteAlertRule(sender, String(req.params.id ?? ""));
      return sendJson(res, 200, { deleted: String(req.params.id ?? ""), watermark: api.health.watermark() });
    }, true),
  );

  app.post(
    "/api/health/recompute",
    route((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const rebuild = body["rebuild"] === true;
      return sendJson(res, 200, api.health.recompute({ rebuild }));
    }, true),
  );
}
