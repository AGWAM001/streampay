"use client";

/**
 * Inline banner for one saved cash-out preference (issue #846). Shows old vs
 * new anchor terms with "Keep" / "Update snapshot" actions. Advisory only: it
 * never blocks a cash-out, and the live quote at confirmation is authoritative.
 */

import { useT } from "@/lib/i18n/provider";
import type { Formatter } from "@/lib/i18n/format";
import {
  effectiveFee,
  feeShape,
  formatTermAmount,
  type AnchorTerms,
  type CashOutPreference,
  type PreferenceCheck,
  type TermsAlert,
} from "@/lib/offramp/preference-terms";

function alertText(t: Formatter, a: TermsAlert, asset: string): string {
  switch (a.kind) {
    case "fee-increase":
      return t("cashOut.feeIncrease", { oldFee: formatTermAmount(a.oldFee), newFee: formatTermAmount(a.newFee), asset });
    case "max-below-typical":
      return t("cashOut.maxBelow", { oldMax: formatTermAmount(a.oldMax), newMax: formatTermAmount(a.newMax), asset });
    case "min-above-typical":
      return t("cashOut.minAbove", { oldMin: formatTermAmount(a.oldMin), newMin: formatTermAmount(a.newMin), asset });
  }
}

export function summarizeAlerts(
  t: Formatter,
  alerts: TermsAlert[],
  asset: string
): string {
  return alerts.map((a) => alertText(t, a, asset)).join(" ");
}

export interface CashOutPreferenceCardProps {
  preference: CashOutPreference;
  check: PreferenceCheck | "loading";
  onKeep: () => void;
  onUpdateSnapshot: (terms: AnchorTerms) => void;
}

export default function CashOutPreferenceCard({
  preference,
  check,
  onKeep,
  onUpdateSnapshot,
}: CashOutPreferenceCardProps) {
  const t = useT();
  const { anchorId, asset, typicalAmount, snapshot } = preference;
  const heading = t("cashOut.heading", { asset, anchor: anchorId });

  return (
    <section aria-label={t("cashOut.prefAria", { heading })} data-testid="cashout-pref">
      <h3>{heading}</h3>
      <p>
        {t("cashOut.usualAmount", { amount: formatTermAmount(typicalAmount), asset })}
        {snapshot
          ? ` · ${t("cashOut.snapshotSummary", {
              fee: formatTermAmount(effectiveFee(snapshot, typicalAmount)),
              asset,
              min: formatTermAmount(snapshot.minAmount),
              max: formatTermAmount(snapshot.maxAmount),
            })}`
          : ""}
      </p>

      {check === "loading" ? (
        <p role="status">{t("cashOut.checking")}</p>
      ) : check.status === "unverified" ? (
        <p role="status" data-testid="cashout-unverified">
          {t("cashOut.unverified")}
        </p>
      ) : check.status === "delisted" ? (
        <p role="alert" data-testid="cashout-delisted">
          {t("cashOut.delisted", { asset, anchor: anchorId })}
        </p>
      ) : check.status === "changed" && snapshot ? (
        <div role="alert" data-testid="cashout-alert">
          <p>{summarizeAlerts(t, check.diff.alerts, asset)}</p>
          {check.diff.representationChanged && (
            <p>
              {t("cashOut.feeShapeChanged", { from: feeShape(snapshot), to: feeShape(check.current) })}
            </p>
          )}
          <p>{t("cashOut.advisory")}</p>
          <button type="button" onClick={onKeep}>
            {t("cashOut.keep")}
          </button>{" "}
          <button type="button" onClick={() => onUpdateSnapshot(check.current)}>
            {t("cashOut.updateSnapshot")}
          </button>
        </div>
      ) : null}
    </section>
  );
}
