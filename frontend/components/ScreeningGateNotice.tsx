"use client";

/**
 * Outcome states for the operator screening hook (#804). Renders nothing
 * when screening is disabled or no counterparty is entered yet. The fail
 * mode is always shown while screening is active, and a block explains
 * that it is operator policy in this UI — not a StreamPay/onchain
 * determination — with the operator's appeal/contact placeholder.
 */

import { useT } from "@/lib/i18n/provider";
import type {
  ResolvedScreeningConfig,
  ScreeningGateState,
} from "@/lib/compliance/screening-hook";

export default function ScreeningGateNotice({
  config,
  state,
}: {
  config: ResolvedScreeningConfig;
  state: ScreeningGateState;
}) {
  const t = useT();
  if (!config.enabled || state.kind === "disabled" || state.kind === "idle") {
    return null;
  }

  const modeLine =
    config.failMode === "fail-closed"
      ? t("screeningHook.modeFailClosed")
      : t("screeningHook.modeWarnOnly");

  let body: string;
  let tone: "info" | "warning" | "error" = "info";
  if (state.kind === "pending") {
    body = t("screeningHook.pending");
  } else if (state.kind === "error") {
    tone = config.failMode === "fail-closed" ? "error" : "warning";
    body =
      config.failMode === "fail-closed"
        ? t("screeningHook.errorFailClosed")
        : t("screeningHook.errorWarnOnly");
  } else if (state.result.outcome === "block") {
    tone = "error";
    body = t("screeningHook.block", {
      contact: config.appealContact ?? t("screeningHook.appealPlaceholder"),
    });
  } else if (state.result.outcome === "review") {
    tone = "warning";
    body = t("screeningHook.review");
  } else {
    body = t("screeningHook.allow");
  }

  const border =
    tone === "error"
      ? "var(--status-danger-border)"
      : tone === "warning"
        ? "var(--status-warning-border)"
        : "var(--border-default)";
  const background =
    tone === "error" ? "var(--status-danger-subtle)" : tone === "warning"
      ? "var(--status-warning-subtle)"
      : "var(--surface-subtle)";

  return (
    <div
      role={tone === "info" ? "status" : "alert"}
      data-testid="screening-gate-notice"
      data-screening-state={
        state.kind === "result" ? state.result.outcome : state.kind
      }
      style={{
        border: `1px solid ${border}`,
        background,
        borderRadius: "8px",
        padding: "10px 14px",
        margin: "10px 0",
        fontSize: "0.9rem",
      }}
    >
      <div>{body}</div>
      <div className="muted" style={{ marginTop: "4px" }}>
        {modeLine}
      </div>
    </div>
  );
}
