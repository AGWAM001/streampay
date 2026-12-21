/**
 * HTTP wiring for the GraphQL read API (#576).
 *
 * `POST /graphql` accepts only `{ queryId, variables, tenant }`.
 * - A `query` field (ad-hoc text) is rejected: persisted queries only.
 * - An unknown `queryId` is rejected.
 * - Rate-budget exhaustion returns 429 with `retryAfter`.
 * Execution errors are returned GraphQL-style as `{ data: null, errors }`.
 *
 * `GET /graphql/schema` serves the SDL verbatim.
 * `GET /graphql/subscribe` serves persisted subscriptions over SSE (#894).
 */
import type express from "express";
import type { StreamStore } from "../store.js";
import { GRAPHQL_SDL } from "./schema.js";
import { PERSISTED_QUERY_IDS } from "./persisted.js";
import { SubscriptionHub, validatePersistedSubscriptions, type SubscriptionHubOptions } from "./subscriptions.js";
import { registerSubscribeRoute } from "./subscribe-handler.js";
import {
  executePersistedQuery,
  GraphQLExecutionError,
  PerTenantRateLimiter,
  validatePersistedQueries,
  DEFAULT_TENANT,
} from "./executor.js";

export interface GraphQLHandlerOptions {
  /** When true, Stellar addresses are truncated via the shared redaction (#487). */
  redactAddresses?: boolean;
  rateLimiter?: PerTenantRateLimiter;
  maxDepth?: number;
  maxComplexity?: number;
  /** Maximum weighted cost per query (#878). */
  maxCost?: number;
  /**
   * Persisted subscriptions over SSE (`GET /graphql/subscribe`, #894).
   * Enabled by default; `false` leaves the endpoint unregistered.
   */
  subscriptions?: false | (SubscriptionHubOptions & { heartbeatMs?: number });
}

export function registerGraphQLRoutes(
  app: express.Express,
  store: StreamStore,
  options: GraphQLHandlerOptions = {}
): SubscriptionHub | undefined {
  // Fail fast at boot if an allowlisted query or subscription ever exceeds
  // the limits or its declared cost budget.
  validatePersistedQueries(options.maxDepth, options.maxComplexity, options.maxCost);
  validatePersistedSubscriptions(options.maxDepth, options.maxComplexity);
  const rateLimiter = options.rateLimiter ?? new PerTenantRateLimiter();
  const redactAddresses =
    options.redactAddresses ?? (process.env.GRAPHQL_REDACT_ADDRESSES === "1" || process.env.REDACT_ADDRESSES === "1");

  app.get("/graphql/schema", (_req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.send(GRAPHQL_SDL);
  });

  app.get("/graphql", (_req, res) => {
    res.status(400).json({
      data: null,
      errors: [{ message: "ad-hoc queries are not supported; POST /graphql with a persisted queryId" }],
      persistedQueries: PERSISTED_QUERY_IDS,
    });
  });

  app.post("/graphql", (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.query === "string" && body.query.length > 0) {
      return res.status(400).json({
        data: null,
        errors: [{ message: "ad-hoc query text is not supported; use a persisted queryId" }],
      });
    }
    const queryId = body.queryId;
    if (typeof queryId !== "string" || queryId.length === 0) {
      return res.status(400).json({
        data: null,
        errors: [{ message: "queryId is required" }],
        persistedQueries: PERSISTED_QUERY_IDS,
      });
    }
    const variables =
      body.variables !== null && typeof body.variables === "object"
        ? (body.variables as Record<string, unknown>)
        : {};
    // With API keys enforced (#811) the tenant is bound to the key; a body
    // tenant naming someone else is rejected rather than silently honoured.
    const keyTenant = req.apiKeyPrincipal?.tenantId;
    const tenant =
      keyTenant ??
      (typeof body.tenant === "string" && body.tenant.length > 0 ? body.tenant : DEFAULT_TENANT);
    if (keyTenant && typeof body.tenant === "string" && body.tenant.length > 0 && body.tenant !== keyTenant) {
      return res.status(403).json({
        data: null,
        errors: [{ message: "tenant does not match the API key", extensions: { code: "tenant_mismatch" } }],
      });
    }
    try {
      const result = executePersistedQuery(queryId, variables, {
        store,
        redactAddresses,
        rateLimiter,
        tenant,
        maxDepth: options.maxDepth,
        maxComplexity: options.maxComplexity,
        maxCost: options.maxCost,
      });
      return res.json(result);
    } catch (err) {
      if (err instanceof GraphQLExecutionError) {
        const payload: Record<string, unknown> = {
          data: null,
          errors: [
            {
              message: err.message,
              ...(err.extensions ? { extensions: err.extensions } : {}),
            },
          ],
        };
        if (err.extensions) payload.extensions = err.extensions;
        if (err.status === 429) {
          const fromExtension = err.extensions?.retryAfterSeconds;
          const retryAfter =
            typeof fromExtension === "number" && fromExtension > 0
              ? fromExtension
              : Number(/retry after (\d+)s/.exec(err.message)?.[1] ?? 60);
          payload.retryAfter = retryAfter;
          res.setHeader("Retry-After", String(retryAfter));
        }
        return res.status(err.status).json(payload);
      }
      return res.status(500).json({ data: null, errors: [{ message: err instanceof Error ? err.message : String(err) }] });
    }
  });

  if (options.subscriptions === false) return undefined;
  const hub = new SubscriptionHub(store, options.subscriptions ?? {});
  registerSubscribeRoute(app, {
    hub,
    rateLimiter,
    redactAddresses,
    heartbeatMs: options.subscriptions?.heartbeatMs,
    maxDepth: options.maxDepth,
    maxComplexity: options.maxComplexity,
  });
  // Reachable by the process owner for a clean close on shutdown.
  app.locals.graphqlSubscriptionHub = hub;
  return hub;
}
