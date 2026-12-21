/**
 * HTTP transport for GraphQL subscriptions (#894): Server-Sent Events.
 *
 *   GET /graphql/subscribe?queryId=StreamLifecycle&variables={"streamId":"1"}
 *       [&tenant=<tenant>]   [Last-Event-ID: <id> | &lastEventId=<id>]
 *
 * Why SSE rather than WebSocket: delivery is one-way (server -> client), the
 * persisted operation and its variables fit in the request line, and SSE's
 * native reconnect sends `Last-Event-ID`, which is exactly the resume cursor
 * this feature needs. It runs on the existing Express server and auth
 * middleware with no new dependency and no protocol upgrade path to harden,
 * and the repo already serves SSE (`/events/stream`). A WebSocket would add a
 * dependency (or hand-rolled framing) to gain client->server messages that
 * persisted, single-operation subscriptions do not use.
 *
 * One connection carries one subscription, so the per-tenant connection cap
 * and the per-tenant subscription cap are the same number.
 *
 * Frames:
 *   id: <seq:n>            event: next    data: {"data":{"<field>":{…selected…}}}
 *   : ping                 (comment heartbeat, every `heartbeatMs`)
 *   event: close           data: {"reason":"slow_consumer"|"server_shutdown","reconnect":true}
 */
import type express from "express";
import { redactEvent } from "../redaction.js";
import { GraphQLExecutionError, type PerTenantRateLimiter } from "./executor.js";
import { PERSISTED_QUERIES, PERSISTED_SUBSCRIPTION_IDS, getPersistedSubscription } from "./persisted.js";
import { parseCursor, type LifecycleCursor, type LifecycleEvent } from "./lifecycle.js";
import {
  InvalidResumeCursorError,
  SubscriptionLimitError,
  prepareSubscription,
  type CloseReason,
  type SubscriberSink,
  type SubscriptionHub,
  type SubscriptionPlan,
} from "./subscriptions.js";
import type { FieldNode } from "./parser.js";

export const DEFAULT_HEARTBEAT_MS = 15_000;
/** After a terminal frame, a transport that still has not flushed is destroyed. */
const CLOSE_GRACE_MS = 250;

export interface SubscribeRouteOptions {
  hub: SubscriptionHub;
  rateLimiter: PerTenantRateLimiter;
  redactAddresses: boolean;
  heartbeatMs?: number;
  maxDepth?: number;
  maxComplexity?: number;
}

function fail(res: express.Response, status: number, message: string, code?: string, extra: Record<string, unknown> = {}): void {
  res.status(status).json({
    data: null,
    errors: [{ message, ...(code ? { extensions: { code } } : {}) }],
    ...extra,
  });
}

/** Project a lifecycle event onto the selected fields (payload redacted like other event nodes). */
export function projectLifecycleEvent(
  event: LifecycleEvent,
  selections: FieldNode[],
  redactAddresses: boolean
): Record<string, unknown> {
  const redacted = redactEvent(
    {
      id: event.eventId,
      stream_id: event.streamId,
      event_type: event.type,
      ledger: event.ledger,
      ledger_closed_at: event.ledgerClosedAt,
      payload: event.payload,
    },
    redactAddresses
  );
  const values: Record<string, unknown> = {
    id: event.id,
    seq: event.seq,
    eventId: event.eventId,
    streamId: event.streamId,
    type: event.type,
    ledger: event.ledger,
    ledgerClosedAt: event.ledgerClosedAt,
    payload: JSON.stringify(redacted.payload ?? null),
  };
  const out: Record<string, unknown> = {};
  for (const field of selections) out[field.alias ?? field.name] = values[field.name];
  return out;
}

function sseSink(
  res: express.Response,
  plan: SubscriptionPlan,
  redactAddresses: boolean,
  heartbeat: NodeJS.Timeout
): SubscriberSink {
  let drainCallback: (() => void) | undefined;
  res.on("drain", () => drainCallback?.());
  return {
    send(event) {
      const frame = `id: ${event.id}\nevent: next\ndata: ${JSON.stringify({
        data: { [plan.responseKey]: projectLifecycleEvent(event, plan.selections, redactAddresses) },
      })}\n\n`;
      return res.write(frame);
    },
    onDrain(callback) {
      drainCallback = callback;
    },
    close(reason: CloseReason) {
      clearInterval(heartbeat);
      if (!res.writableEnded) {
        res.write(`event: close\ndata: ${JSON.stringify({ reason, reconnect: true })}\n\n`);
        res.end();
      }
      // A client that stopped reading would keep `end()` pending forever.
      setTimeout(() => res.socket?.destroy(), CLOSE_GRACE_MS).unref();
    },
  };
}

export function registerSubscribeRoute(app: express.Express, options: SubscribeRouteOptions): void {
  const { hub, rateLimiter, redactAddresses } = options;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  app.get("/graphql/subscribe", (req, res) => {
    // Persisted subscriptions only: ad-hoc subscription text is rejected exactly
    // like ad-hoc query text on POST /graphql.
    const adhoc = req.query.query ?? req.query.subscription;
    if (typeof adhoc === "string" && adhoc.length > 0) {
      return fail(res, 400, "ad-hoc subscription text is not supported; use a persisted queryId");
    }
    const queryId = req.query.queryId;
    if (typeof queryId !== "string" || queryId.length === 0) {
      return fail(res, 400, "queryId is required", undefined, { persistedSubscriptions: PERSISTED_SUBSCRIPTION_IDS });
    }
    if (!getPersistedSubscription(queryId)) {
      const isQuery = Object.prototype.hasOwnProperty.call(PERSISTED_QUERIES, queryId);
      return fail(
        res,
        400,
        isQuery
          ? `${queryId} is a persisted query, not a subscription; POST /graphql to run it`
          : `unknown persisted subscription: ${queryId}`,
        undefined,
        { persistedSubscriptions: PERSISTED_SUBSCRIPTION_IDS }
      );
    }

    let variables: Record<string, unknown> = {};
    if (typeof req.query.variables === "string" && req.query.variables.length > 0) {
      try {
        const parsed: unknown = JSON.parse(req.query.variables);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        variables = parsed as Record<string, unknown>;
      } catch {
        return fail(res, 400, "variables must be a JSON object");
      }
    }

    // Tenant: bound to the API key when one is presented (#811); a request
    // naming a different tenant is rejected, not silently honoured.
    const keyTenant = req.apiKeyPrincipal?.tenantId;
    const requested = typeof req.query.tenant === "string" && req.query.tenant.length > 0 ? req.query.tenant : undefined;
    if (keyTenant && requested && requested !== keyTenant) {
      return fail(res, 403, "tenant does not match the API key", "tenant_mismatch");
    }
    const tenant = keyTenant ?? requested ?? "default";

    let resumeFrom: LifecycleCursor | undefined;
    const rawCursor = (req.headers["last-event-id"] as string | undefined) ?? (req.query.lastEventId as string | undefined);
    if (typeof rawCursor === "string" && rawCursor.length > 0) {
      const parsed = parseCursor(rawCursor);
      if (!parsed) return fail(res, 400, "Last-Event-ID must be an event id previously issued by this endpoint", "invalid_resume_cursor");
      resumeFrom = parsed;
    }

    let plan: SubscriptionPlan;
    try {
      plan = prepareSubscription(queryId, variables, { maxDepth: options.maxDepth, maxComplexity: options.maxComplexity });
      // Cheap rejections first, so a refused request does not spend budget.
      hub.assertCapacity(tenant);
      if (resumeFrom) hub.assertResumable(resumeFrom);
    } catch (err) {
      return sendSubscribeError(res, err);
    }

    // Setup cost is charged once, here, from the same per-tenant budget the
    // queries draw on. Delivered events are not charged again.
    const charge = rateLimiter.tryConsume(tenant, plan.complexity);
    if (!charge.allowed) {
      res.setHeader("Retry-After", String(charge.retryAfterSeconds));
      return fail(res, 429, `rate budget exhausted for tenant ${tenant}; retry after ${charge.retryAfterSeconds}s`, "rate_limited", {
        retryAfter: charge.retryAfterSeconds,
      });
    }

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, heartbeatMs);
    heartbeat.unref();

    let handle;
    try {
      // Registered before headers go out; nothing is sent until a later tick.
      handle = hub.subscribe(
        { tenant, scope: plan.scope, types: plan.types, resumeFrom },
        sseSink(res, plan, redactAddresses, heartbeat)
      );
    } catch (err) {
      clearInterval(heartbeat);
      return sendSubscribeError(res, err);
    }
    res.on("close", () => {
      clearInterval(heartbeat);
      handle.unsubscribe();
    });
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    res.write(": ok\n\n");
  });
}

function sendSubscribeError(res: express.Response, err: unknown): void {
  if (err instanceof SubscriptionLimitError) return fail(res, 429, err.message, err.code);
  if (err instanceof InvalidResumeCursorError) return fail(res, 400, err.message, err.code);
  if (err instanceof GraphQLExecutionError) return fail(res, err.status, err.message);
  return fail(res, 500, err instanceof Error ? err.message : String(err));
}
