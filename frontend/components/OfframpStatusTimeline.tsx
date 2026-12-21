"use client";

/**
 * Off-ramp status timeline (issue #772): one coherent view of an anchor
 * withdrawal — current normalised status, the anchor's raw SEP-24
 * status, tracker health, and the append-only history from the indexer
 * (`GET /api/offramp/trackers/...`, see `lib/offramp-status`).
 *
 * Presentational: the parent fetches (and re-fetches) the timeline.
 * Data honesty rules: a stale/auth-parked/not-found tracker says so
 * instead of implying progress; recorded-but-not-applied observations
 * (terminal lock, out-of-order, unrecognised future status) stay
 * visible and labelled; the raw anchor status is always shown next to
 * the normalised label so nothing is hidden by the mapping.
 */

import {
  offrampPollStateLabel,
  offrampStatusLabel,
  type OfframpTrackerTimeline,
} from "@/lib/offramp-status";
import { useT } from "@/lib/i18n/provider";

export interface OfframpStatusTimelineProps {
  timeline: OfframpTrackerTimeline;
}

function formatWhen(iso: string | null): string {
  if (!iso) return "—";
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString();
}

export default function OfframpStatusTimeline({
  timeline,
}: OfframpStatusTimelineProps) {
  const t = useT();
  return (
    <section aria-label={t("offrampStatus.aria")} data-testid="offramp-timeline">
      <header>
        <h3 style={{ margin: "0 0 4px" }}>
          {offrampStatusLabel(timeline.status)}
          {timeline.asset_code ? ` · ${timeline.asset_code}` : ""}
        </h3>
        <p className="muted" style={{ margin: "0 0 4px" }}>
          {t("offrampStatus.viaTransaction", { domain: timeline.anchor_domain, id: timeline.anchor_tx_id })}
        </p>
        <p className="muted" style={{ margin: "0 0 12px" }} data-testid="offramp-poll-state">
          {offrampPollStateLabel(timeline)}
          {timeline.raw_status ? (
            <>
              {" "}
              {t("offrampStatus.anchorStatus")} <code>{timeline.raw_status}</code>
            </>
          ) : null}
          {timeline.last_polled_at
            ? ` · last checked ${formatWhen(timeline.last_polled_at)}`
            : ""}
        </p>
      </header>

      {timeline.history.length === 0 ? (
        <p className="muted" data-testid="offramp-empty">
          {t("offrampStatus.noneReported")}
        </p>
      ) : (
        <ol style={{ margin: 0, paddingLeft: 20 }}>
          {timeline.history.map((entry) => (
            <li key={entry.seq} style={{ marginBottom: 8 }}>
              <span>{offrampStatusLabel(entry.status)}</span>{" "}
              <code>{entry.raw_status}</code>{" "}
              <span className="muted">{formatWhen(entry.observed_at)}</span>
              {!entry.applied ? (
                <span className="muted">
                  {" "}
                  {t("offrampStatus.recordedNotApplied")}{entry.note ? `: ${entry.note}` : ""})
                </span>
              ) : entry.regressed ? (
                <span className="muted"> {t("offrampStatus.regressed")}</span>
              ) : entry.note ? (
                <span className="muted"> ({entry.note})</span>
              ) : null}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
