"use client";

/**
 * Stream detail timeline (#840): lifecycle events, accrual segments, and
 * settlement history from the indexer replay surface
 * (`/api/stream-history`), with running totals and tx links.
 *
 * Data honesty: freshness is a real synced-vs-tip check (indexer health
 * `lastLedger` vs chain tip, via the history route); when either side is
 * unknown the badge says so instead of claiming live. Indexer-down or
 * zero events renders a labelled contract-read snapshot instead of
 * fabricated/empty history, and a history that cannot be paged to the end
 * is flagged truncated, never silently capped. Long histories paginate
 * (50/page).
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { EMPTY_STREAM_HISTORY_FILTERS, filterStreamHistory, streamHistoryCsv, type StreamHistoryFilters } from "@/lib/stream-history-export";

import { useLocale } from "@/lib/i18n/provider";
import { APP_NETWORK_LABEL, explorerTxUrl } from "@/lib/network";
import {
  assessTimelineFreshness,
  buildFallbackTimeline,
  buildTimeline,
  paginateTimeline,
  type TimelineEntry,
  type TimelineFreshness,
  type TimelineSourceEvent,
} from "@/lib/stream-timeline";
import type { StreamView } from "@/lib/stream-types";

const PAGE_SIZE = 50;

export interface StreamTimelineProps {
  stream: StreamView;
  /** Connected wallet address; absent/other addresses are direction-neutral. */
  walletAddress?: string | null;
  /** Asset decimals for amount formatting. */
  decimals?: number;
  /** Injectable fetcher for tests; defaults to the history proxy route. */
  fetchHistory?: (streamId: string) => Promise<HistoryPage>;
  /** Current tip ledger override (tests); normally from the history route. */
  tipLedger?: number | null;
}

export interface HistoryPage {
  events: TimelineSourceEvent[];
  next_cursor: number | null;
  /** Indexer synced-through ledger (health), null when unknown. */
  syncedLedger?: number | null;
  /** Chain tip ledger, null when unknown. */
  tipLedger?: number | null;
  /** True when paging stopped before the end (non-advancing cursor). */
  truncated?: boolean;
}

async function defaultFetchHistory(streamId: string): Promise<HistoryPage> {
  const events: TimelineSourceEvent[] = [];
  let after = 0;
  let syncedLedger: number | null = null;
  let tipLedger: number | null = null;
  let truncated = false;
  // Page through the replay cursor to the end — no silent event cap. The
  // only stop besides the end is a non-advancing cursor, which is surfaced
  // as truncated instead of looping or pretending completeness.
  for (;;) {
    const response = await fetch(
      `/api/stream-history?stream_id=${streamId}&after=${after}&limit=250`
    );
    if (!response.ok) {
      throw new Error(`stream history unavailable (HTTP ${response.status})`);
    }
    const body = (await response.json()) as {
      events: TimelineSourceEvent[];
      next_cursor: number | null;
      synced_ledger?: number | null;
      tip_ledger?: number | null;
    };
    events.push(...body.events);
    if (typeof body.synced_ledger === "number") syncedLedger = body.synced_ledger;
    if (typeof body.tip_ledger === "number") tipLedger = body.tip_ledger;
    if (body.next_cursor === null || body.events.length === 0) break;
    if (body.next_cursor <= after) {
      truncated = true;
      break;
    }
    after = body.next_cursor;
  }
  return { events, next_cursor: null, syncedLedger, tipLedger, truncated };
}

export default function StreamTimeline({
  stream,
  walletAddress = null,
  decimals,
  fetchHistory = defaultFetchHistory,
  tipLedger = null,
}: StreamTimelineProps) {
  const { t, formatToken } = useLocale();
  const displayDecimals = decimals ?? 7;
  const [entries, setEntries] = useState<TimelineEntry[] | null>(null);
  const [freshness, setFreshness] = useState<TimelineFreshness | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [page, setPage] = useState(0);
  // Initial filters come from the URL (an external store): the server
  // snapshot is empty so hydration matches, then the client snapshot
  // supplies the real query string without a set-state-in-effect.
  const search = useSyncExternalStore(
    (onChange) => {
      window.addEventListener("popstate", onChange);
      return () => window.removeEventListener("popstate", onChange);
    },
    () => window.location.search,
    () => "",
  );
  const urlFilters = useMemo<StreamHistoryFilters>(() => {
    const params = new URLSearchParams(search);
    return {
      type: params.get("type") ?? "",
      from: params.get("from") ?? "",
      to: params.get("to") ?? "",
      streamId: params.get("stream_id") ?? stream.id,
      counterparty: params.get("counterparty") ?? "",
      asset: params.get("asset") ?? "",
      direction: (["all", "sent", "received", "neither"].includes(params.get("direction") ?? "")
        ? params.get("direction") : "all") as StreamHistoryFilters["direction"],
    };
  }, [search, stream.id]);
  const [filterOverride, setFilterOverride] = useState<{
    streamId: string;
    filters: StreamHistoryFilters;
  } | null>(null);
  const filters =
    filterOverride?.streamId === stream.id ? filterOverride.filters : urlFilters;
  const setFilters = (next: StreamHistoryFilters) =>
    setFilterOverride({ streamId: stream.id, filters: next });

  useEffect(() => {
    const url = new URL(window.location.href);
    const values: Record<string, string> = {
      type: filters.type, from: filters.from, to: filters.to,
      stream_id: filters.streamId, counterparty: filters.counterparty,
      asset: filters.asset, direction: filters.direction === "all" ? "" : filters.direction,
    };
    for (const [key, value] of Object.entries(values)) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    window.history.replaceState({}, "", url.toString());
  }, [filters]);

  const filteredEntries = useMemo(
    () => filterStreamHistory(entries ?? [], stream, filters, walletAddress),
    [entries, stream, filters, walletAddress]
  );

  const updateFilter = (key: keyof StreamHistoryFilters, value: string) => {
    setPage(0);
    setFilters({ ...filters, [key]: value });
  };

  const downloadCsv = () => {
    const csv = streamHistoryCsv(filteredEntries, stream, decimals ?? null, truncated || entries?.some((entry) => entry.kind === "snapshot") === true, walletAddress);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const network = APP_NETWORK_LABEL;
    const from = filters.from || "all";
    const to = filters.to || "all";
    link.href = url;
    link.download = `stream-history-${network}-${stream.sender.slice(0, 8)}-${from}-${to}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  useEffect(() => {
    let active = true;
    fetchHistory(stream.id)
      .then((page) => {
        if (!active) return;
        setTruncated(page.truncated === true);
        if (page.events.length === 0) {
          // An existing stream with zero indexed events: the indexer has
          // not caught up to its creation. Show the labelled snapshot,
          // not an empty list implying nothing happened.
          setEntries(
            buildFallbackTimeline(stream, BigInt(Math.floor(Date.now() / 1000)))
          );
          setFreshness({
            state: "unavailable",
            reason: "indexer returned no events for this stream",
          });
          return;
        }
        setEntries(buildTimeline(page.events, stream.id));
        setFreshness(
          assessTimelineFreshness({
            lastSyncedLedger: page.syncedLedger ?? null,
            tipLedger: tipLedger ?? page.tipLedger ?? null,
          })
        );
      })
      .catch((error: unknown) => {
        if (!active) return;
        // Indexer down: labelled contract snapshot, no fabricated history.
        setEntries(
          buildFallbackTimeline(stream, BigInt(Math.floor(Date.now() / 1000)))
        );
        setFreshness({
          state: "unavailable",
          reason: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      active = false;
    };
    // stream snapshot identity changes on poll; history is keyed by id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream.id, fetchHistory, tipLedger]);

  const paged = useMemo(
    () => paginateTimeline(filteredEntries, page, PAGE_SIZE),
    [filteredEntries, page]
  );

  return (
    <section className="card" aria-label={t("timeline.title")}>
      <h2>{t("timeline.title")}</h2>
      {freshness?.state === "lagging" && (
        <p className="warn" role="status" data-testid="timeline-stale">
          {t("timeline.stale", { ledger: freshness.lastSyncedLedger })}
        </p>
      )}
      {freshness?.state === "unknown" && (
        <p className="warn" role="status" data-testid="timeline-freshness-unknown">
          {t("timeline.freshnessUnknown")}
        </p>
      )}
      {truncated && (
        <p className="warn" role="status" data-testid="timeline-truncated">
          {t("timeline.truncated")}
        </p>
      )}
      {freshness?.state === "unavailable" && (
        <p className="warn" role="status" data-testid="timeline-unavailable">
          {t("timeline.unavailable")}
        </p>
      )}
      <fieldset className="stream-history-filters" aria-label={t("timeline.filters.aria")}>
        <legend>{t("timeline.filters.legend")}</legend>
        <label>{t("timeline.filters.eventType")}
          <select value={filters.type} onChange={(event) => updateFilter("type", event.target.value)}>
            <option value="">{t("timeline.filters.allTypes")}</option>
            {[...new Set((entries ?? []).map((entry) => entry.rawType))].sort().map((type) => <option key={type} value={type}>{type}</option>)}
          </select>
        </label>
        <label>{t("timeline.filters.from")}
          <input type="date" value={filters.from} onChange={(event) => updateFilter("from", event.target.value)} />
        </label>
        <label>{t("timeline.filters.to")}
          <input type="date" value={filters.to} onChange={(event) => updateFilter("to", event.target.value)} />
        </label>
        <label>{t("timeline.filters.streamId")}
          <input inputMode="numeric" value={filters.streamId} onChange={(event) => updateFilter("streamId", event.target.value)} />
        </label>
        <label>{t("timeline.filters.counterparty")}
          <input value={filters.counterparty} onChange={(event) => updateFilter("counterparty", event.target.value)} placeholder={t("timeline.filters.searchAddress")} />
        </label>
        <label>{t("timeline.filters.asset")}
          <input value={filters.asset} onChange={(event) => updateFilter("asset", event.target.value)} placeholder={stream.token} />
        </label>
        <label>{t("timeline.filters.direction")}
          <select value={filters.direction} onChange={(event) => updateFilter("direction", event.target.value)}>
            <option value="all">{t("timeline.filters.allDirections")}</option>
            <option value="sent">{t("timeline.filters.sent")}</option>
            <option value="received">{t("timeline.filters.received")}</option>
            <option value="neither">{t("timeline.filters.neither")}</option>
          </select>
        </label>
        <button type="button" onClick={() => { setPage(0); setFilters({ ...EMPTY_STREAM_HISTORY_FILTERS, streamId: stream.id }); }}>{t("timeline.filters.clear")}</button>
        <button type="button" onClick={downloadCsv} disabled={entries === null}>{t("timeline.filters.export")} ({filteredEntries.length}{")"}</button>
        <p className="muted">{t("timeline.filters.help")}</p>
      </fieldset>
      {entries !== null && filteredEntries.length === 0 && (
        <p className="muted" role="status">{t("timeline.filters.noMatches")}</p>
      )}
      <ol>
        {paged.items.map((entry) => (
          <li key={entry.id} tabIndex={0}>
            {entry.segmentBefore && entry.segmentBefore.activeSeconds > 0n && (
              <p className="muted">
                {t("timeline.segment", {
                  amount: formatToken(entry.segmentBefore.accruedDelta, displayDecimals),
                  seconds: Number(entry.segmentBefore.activeSeconds),
                })}
              </p>
            )}
            <p>
              <strong>
                {entry.kind === "snapshot"
                  ? t("timeline.fallbackSnapshot")
                  : t("timeline.kind", { kind: entry.kind })}
              </strong>
              {entry.amount !== null &&
                ` — ${formatToken(entry.amount, displayDecimals)}`}
              {entry.actor && <span className="mono"> {entry.actor}</span>}
            </p>
            <p className="muted">
              {entry.timeKind === "snapshot"
                ? t("timeline.snapshotTime", { time: entry.ledgerClosedAt })
                : t("timeline.ledgerTime", { time: entry.ledgerClosedAt })}
              {entry.ledger > 0 && ` · #${entry.ledger}`}
              {entry.txHash && (
                <>
                  {" · "}
                  <a
                    href={explorerTxUrl(entry.txHash)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("timeline.tx")}
                  </a>
                </>
              )}
            </p>
            <p className="muted">
              {entry.totalsAfter.claimable === null ||
              entry.totalsAfter.refundable === null
                ? // Snapshot without indexer history: claimable/refundable
                  // cannot be derived from deposit alone (paused or
                  // rate-changed streams), so they are unknown, not guessed.
                  t("timeline.snapshotTotals", {
                    deposit: formatToken(entry.totalsAfter.deposit, displayDecimals),
                    withdrawn: formatToken(
                      entry.totalsAfter.withdrawn,
                      displayDecimals
                    ),
                  })
                : t("timeline.totals", {
                    withdrawn: formatToken(
                      entry.totalsAfter.withdrawn,
                      displayDecimals
                    ),
                    claimable: formatToken(
                      entry.totalsAfter.claimable,
                      displayDecimals
                    ),
                    refundable: formatToken(
                      entry.totalsAfter.refundable,
                      displayDecimals
                    ),
                  })}
            </p>
          </li>
        ))}
      </ol>
      {paged.pageCount > 1 && (
        <nav aria-label={t("timeline.title")}>
          <button
            type="button"
            disabled={paged.page === 0}
            onClick={() => setPage(paged.page - 1)}
          >
            {t("timeline.previous")}
          </button>
          <span>
            {t("timeline.page", {
              page: paged.page + 1,
              pages: paged.pageCount,
            })}
          </span>
          <button
            type="button"
            disabled={paged.page >= paged.pageCount - 1}
            onClick={() => setPage(paged.page + 1)}
          >
            {t("timeline.next")}
          </button>
        </nav>
      )}
    </section>
  );
}
