/**
 * HTTP download endpoint for scheduled operator reports (issue #872).
 *
 * Route: `GET /api/reports/:reportId/download?exp=<unix>&kid=<hex>&sig=<hex>`
 *
 * Security properties:
 * - Verifies HMAC signature, key id (with rotation overlap), and expiry (with
 *   configured skew leeway) before touching the DB or filesystem.
 * - Locates the file exclusively via internal `report_id` DB lookup + strict
 *   directory containment — never from a user-supplied path.
 * - Fails closed with the exact same `403` status and JSON body for every
 *   error condition so nothing leaks whether a report exists.
 */

import type express from "express";
import { verifyReportLink, type ReportLinkKeyring } from "./links.js";
import type { ReportMetrics } from "./metrics.js";
import type { ReportStore } from "./store.js";
import { GENERIC_LINK_ERROR } from "./types.js";

export interface ReportsApiConfig {
  store: ReportStore;
  keyring: ReportLinkKeyring;
  metrics: ReportMetrics;
  storageDir: string;
  skewSeconds: number;
  now?: () => number;
}

function sendGenericReject(res: express.Response, metrics: ReportMetrics): express.Response {
  metrics.observeDownload("rejected");
  return res.status(403).type("application/json").json(GENERIC_LINK_ERROR);
}

/**
 * Registers the signed-link download route. Only called when scheduled reports
 * are enabled (`REPORT_ENABLED=1`), so the feature exposes no endpoint when off.
 */
export function registerReportRoutes(app: express.Express, api: ReportsApiConfig): void {
  const now = api.now ?? Date.now;

  app.get("/api/reports/:reportId/download", (req, res) => {
    const reportId = String(req.params.reportId ?? "");
    const exp = typeof req.query["exp"] === "string" ? req.query["exp"] : undefined;
    const kid = typeof req.query["kid"] === "string" ? req.query["kid"] : undefined;
    const sig = typeof req.query["sig"] === "string" ? req.query["sig"] : undefined;
    const nowMs = now();

    const verification = verifyReportLink({
      reportId,
      exp,
      kid,
      sig,
      keyring: api.keyring,
      nowMs,
      skewSeconds: api.skewSeconds,
    });
    if (!verification.valid) {
      return sendGenericReject(res, api.metrics);
    }

    const record = api.store.findByReportId(reportId);
    if (!record || record.deleted_at_ms !== null) {
      return sendGenericReject(res, api.metrics);
    }

    // Re-check stored expiry as defense-in-depth alongside the signed `exp`.
    const nowSec = Math.floor(nowMs / 1000);
    const recordExpSec = Math.floor(record.expires_at_ms / 1000);
    if (nowSec >= recordExpSec + api.skewSeconds) {
      return sendGenericReject(res, api.metrics);
    }

    let bytes: Buffer | null;
    try {
      bytes = api.store.readReportBytes(api.storageDir, record.file_name);
    } catch {
      bytes = null;
    }
    if (bytes === null) {
      return sendGenericReject(res, api.metrics);
    }

    api.metrics.observeDownload("served");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="streampay-report-${record.report_id}.json"`
    );
    return res.status(200).send(bytes);
  });
}
