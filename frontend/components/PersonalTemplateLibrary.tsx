"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import {
  clearAllTemplateLibrary,
  clearRecentTemplates,
  loadPersonalTemplateLibrary,
  recordTemplateRecent,
  removeTemplateEntry,
  subscribePersonalTemplateLibrary,
  toggleFavouriteTemplate,
  type PersonalTemplateEntry,
} from "@/lib/templates/personal-library";
import {
  readApprovedTemplateAction,
  readLatestTemplateVersionAction,
} from "@/app/actions";
import type { ApprovedTemplateView } from "@/lib/stellar-read";
import { useOptionalWallet } from "@/lib/wallet-context";

export interface SelectedLibraryTemplate {
  templateId: number;
  version: number;
  token: string;
  approved?: ApprovedTemplateView | null;
}

export interface PersonalTemplateLibraryProps {
  /** Override wallet address (falls back to connected WalletProvider address). */
  address?: string | null;
  /** Override network label/passphrase (falls back to WalletProvider network). */
  network?: string | null;
  /** Called when the user chooses to instantiate/use a template from the library. */
  onSelectTemplate?: (selection: SelectedLibraryTemplate) => void;
  /** Injectable latest-version reader (defaults to `readLatestTemplateVersionAction`). */
  checkLatestVersion?: (templateId: number) => Promise<number | null>;
  /** Injectable approved-template reader (defaults to `readApprovedTemplateAction`). */
  fetchApprovedTemplate?: (
    templateId: number,
    version: number
  ) => Promise<ApprovedTemplateView | null>;
}

function truncateToken(token: string): string {
  if (token.length <= 14) return token;
  return `${token.slice(0, 6)}…${token.slice(-6)}`;
}

const EMPTY_ENTRIES: PersonalTemplateEntry[] = [];

export default function PersonalTemplateLibrary({
  address: addressProp,
  network: networkProp,
  onSelectTemplate,
  checkLatestVersion = readLatestTemplateVersionAction,
  fetchApprovedTemplate = readApprovedTemplateAction,
}: PersonalTemplateLibraryProps) {
  const wallet = useOptionalWallet();
  const effectiveAddress = addressProp !== undefined ? addressProp : (wallet?.address ?? null);
  const effectiveNetwork = networkProp !== undefined ? networkProp : (wallet?.network ?? null);
  const scopeKey = `${effectiveAddress ?? ""}:${effectiveNetwork ?? ""}`;

  const cacheRef = useRef<{ scopeKey: string; raw: string | null; entries: PersonalTemplateEntry[] }>({
    scopeKey: "",
    raw: null,
    entries: EMPTY_ENTRIES,
  });

  const getSnapshot = useCallback((): PersonalTemplateEntry[] => {
    if (!effectiveAddress || typeof window === "undefined") return EMPTY_ENTRIES;
    const loaded = loadPersonalTemplateLibrary(effectiveAddress, effectiveNetwork);
    const serialized = JSON.stringify(loaded);
    if (cacheRef.current.scopeKey === scopeKey && cacheRef.current.raw === serialized) {
      return cacheRef.current.entries;
    }
    cacheRef.current = { scopeKey, raw: serialized, entries: loaded };
    return loaded;
  }, [effectiveAddress, effectiveNetwork, scopeKey]);

  const entries = useSyncExternalStore(
    subscribePersonalTemplateLibrary,
    getSnapshot,
    () => EMPTY_ENTRIES
  );

  // Scoped map of templateId -> latestVersion (`null` = RPC unavailable / unverified)
  const [versionCheckState, setVersionCheckState] = useState<{
    scopeKey: string;
    versions: Record<number, number | null>;
  }>({ scopeKey: "", versions: {} });
  const latestVersions = useMemo(
    () => (versionCheckState.scopeKey === scopeKey ? versionCheckState.versions : {}),
    [versionCheckState, scopeKey]
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [lookupId, setLookupId] = useState("");
  const [lookupVersion, setLookupVersion] = useState("");
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);

  // Check latest approved version per unique templateId.
  const uniqueTemplateIds = useMemo(
    () => Array.from(new Set(entries.map((e) => e.templateId))),
    [entries]
  );

  useEffect(() => {
    if (uniqueTemplateIds.length === 0) return;
    let active = true;

    void Promise.all(
      uniqueTemplateIds.map(async (id) => {
        try {
          const latest = await checkLatestVersion(id);
          return [id, latest] as const;
        } catch {
          return [id, null] as const;
        }
      })
    ).then((results) => {
      if (!active) return;
      const next: Record<number, number | null> = {};
      for (const [id, latest] of results) {
        next[id] = latest;
      }
      setVersionCheckState({ scopeKey, versions: next });
    });

    return () => {
      active = false;
    };
  }, [uniqueTemplateIds, checkLatestVersion, scopeKey]);

  const favourites = useMemo(() => entries.filter((e) => e.favourite), [entries]);
  const recents = useMemo(() => entries.filter((e) => !e.favourite), [entries]);

  async function handleSelect(templateId: number, version: number, token: string) {
    const key = `${templateId}:${version}`;
    setBusyKey(key);
    try {
      let approved: ApprovedTemplateView | null = null;
      try {
        approved = await fetchApprovedTemplate(templateId, version);
      } catch {
        approved = null;
      }
      const resolvedToken = approved?.token || token;
      recordTemplateRecent(
        effectiveAddress,
        { templateId, version, token: resolvedToken },
        effectiveNetwork
      );
      onSelectTemplate?.({
        templateId,
        version,
        token: resolvedToken,
        approved,
      });
    } finally {
      setBusyKey(null);
    }
  }

  function handleToggleFavourite(entry: PersonalTemplateEntry) {
    toggleFavouriteTemplate(
      effectiveAddress,
      { templateId: entry.templateId, version: entry.version, token: entry.token },
      effectiveNetwork
    );
  }

  function handleRemove(entry: PersonalTemplateEntry) {
    removeTemplateEntry(
      effectiveAddress,
      entry.templateId,
      entry.version,
      effectiveNetwork
    );
  }

  function handleClearRecents() {
    clearRecentTemplates(effectiveAddress, effectiveNetwork);
  }

  function handleClearAll() {
    clearAllTemplateLibrary(effectiveAddress, effectiveNetwork);
  }

  async function handleLookupTemplate(mode: "use" | "pin") {
    if (!effectiveAddress) return;
    setLookupError(null);
    const parsedId = Number(lookupId.trim());
    if (!lookupId.trim() || !Number.isInteger(parsedId) || parsedId < 0) {
      setLookupError("Enter a valid non-negative template ID.");
      return;
    }

    setLookupBusy(true);
    try {
      let resolvedVersion: number;
      if (lookupVersion.trim()) {
        const parsedVer = Number(lookupVersion.trim());
        if (!Number.isInteger(parsedVer) || parsedVer < 1) {
          setLookupError("Version must be a positive integer.");
          return;
        }
        resolvedVersion = parsedVer;
      } else {
        const latest = await checkLatestVersion(parsedId);
        if (!latest || latest < 1) {
          setLookupError(`No approved template #${parsedId} found on-chain.`);
          return;
        }
        resolvedVersion = latest;
      }

      const approved = await fetchApprovedTemplate(parsedId, resolvedVersion);
      if (!approved) {
        setLookupError(`Template #${parsedId} v${resolvedVersion} was not found or RPC is unavailable.`);
        return;
      }

      if (mode === "pin") {
        toggleFavouriteTemplate(
          effectiveAddress,
          { templateId: approved.id, version: approved.version, token: approved.token },
          effectiveNetwork
        );
      } else {
        recordTemplateRecent(
          effectiveAddress,
          { templateId: approved.id, version: approved.version, token: approved.token },
          effectiveNetwork
        );
        onSelectTemplate?.({
          templateId: approved.id,
          version: approved.version,
          token: approved.token,
          approved,
        });
      }
      setLookupId("");
      setLookupVersion("");
    } catch {
      setLookupError("Failed to read template from chain.");
    } finally {
      setLookupBusy(false);
    }
  }

  function renderEntry(entry: PersonalTemplateEntry) {
    const key = `${entry.templateId}:${entry.version}`;
    const hasChecked = Object.prototype.hasOwnProperty.call(latestVersions, entry.templateId);
    const latest = latestVersions[entry.templateId];
    const isUnverified = hasChecked && latest === null;
    const isStale = typeof latest === "number" && latest > entry.version;
    const isLatest = typeof latest === "number" && latest > 0 && latest <= entry.version;

    return (
      <li
        key={key}
        data-testid={`library-entry-${entry.templateId}-v${entry.version}`}
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 10,
          padding: "10px 12px",
          borderRadius: 8,
          background: "var(--surface-subtle)",
        }}
      >
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className="mono" style={{ fontWeight: 700, fontSize: 13 }}>
              {/* // i18n-ignore: personal template library UI labels */}
              Template #{entry.templateId} v{entry.version}
            </span>
            {entry.favourite ? (
              <span
                className="badge-pill"
                style={{ background: "var(--status-success-subtle)", color: "var(--green)" }}
              >
                {/* // i18n-ignore: personal template library UI labels */}
                ★ Favourite
              </span>
            ) : (
              <span
                className="badge-pill"
                style={{ background: "var(--surface-subtle)", color: "var(--muted)" }}
              >
                {/* // i18n-ignore: personal template library UI labels */}
                Recent
              </span>
            )}
            {isStale ? (
              <span
                className="status-badge"
                style={{ background: "var(--status-warning-subtle)", color: "var(--amber)" }}
              >
                {/* // i18n-ignore: personal template library UI labels */}
                Outdated — v{latest} available
              </span>
            ) : isUnverified ? (
              <span
                className="status-badge"
                style={{ background: "var(--status-warning-subtle)", color: "var(--amber)" }}
              >
                {/* // i18n-ignore: personal template library UI labels */}
                Unverified (RPC unavailable)
              </span>
            ) : isLatest ? (
              <span
                className="status-badge"
                style={{ background: "var(--status-success-subtle)", color: "var(--green)" }}
              >
                {/* // i18n-ignore: personal template library UI labels */}
                Latest
              </span>
            ) : null}
          </div>
          <div className="mono muted" style={{ fontSize: 12, marginTop: 4 }}>
            {/* // i18n-ignore: personal template library UI labels */}
            Token: {truncateToken(entry.token)}
          </div>
        </div>

        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          {isStale && typeof latest === "number" ? (
            onSelectTemplate ? (
              <button
                type="button"
                className="page-btn"
                style={{ margin: 0, padding: "4px 10px", fontSize: 12 }}
                disabled={busyKey === `${entry.templateId}:${latest}`}
                onClick={() => handleSelect(entry.templateId, latest, entry.token)}
              >
                {/* // i18n-ignore: personal template library UI labels */}
                Use latest (v{latest})
              </button>
            ) : (
              <Link
                href={`/?templateId=${entry.templateId}&version=${latest}`}
                className="page-btn"
                style={{ margin: 0, padding: "4px 10px", fontSize: 12 }}
              >
                {/* // i18n-ignore: personal template library UI labels */}
                Use latest (v{latest})
              </Link>
            )
          ) : null}

          {onSelectTemplate ? (
            <button
              type="button"
              className="page-btn"
              style={{ margin: 0, padding: "4px 10px", fontSize: 12 }}
              disabled={busyKey === key}
              onClick={() => handleSelect(entry.templateId, entry.version, entry.token)}
            >
              {busyKey === key ? "Loading…" : "Use"}
            </button>
          ) : null}

          <button
            type="button"
            className="page-btn"
            style={{ margin: 0, padding: "4px 10px", fontSize: 12 }}
            onClick={() => handleToggleFavourite(entry)}
          >
            {entry.favourite ? "Unfavourite" : "Favourite"}
          </button>

          <button
            type="button"
            className="page-btn"
            style={{ margin: 0, padding: "4px 10px", fontSize: 12, color: "var(--red)" }}
            onClick={() => handleRemove(entry)}
          >
            {/* // i18n-ignore: personal template library UI labels */}
            Remove
          </button>
        </div>
      </li>
    );
  }

  return (
    <section
      className="card"
      // i18n-ignore: personal template library UI labels
      aria-label="Personal Template Library"
      data-testid="personal-template-library"
      style={{ marginBottom: 20 }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          marginBottom: 10,
        }}
      >
        <div>
          <h2 style={{ fontSize: 16, margin: 0 }}>
            {/* // i18n-ignore: personal template library UI labels */}
            Personal Template Library
          </h2>
          <p className="muted" style={{ fontSize: 12, margin: "4px 0 0 0" }}>
            {/* // i18n-ignore: personal template library UI labels */}
            Local shortlist of pinned favourites and recent templates (scoped to this wallet and network).
          </p>
        </div>

        {entries.length > 0 ? (
          <div style={{ display: "flex", gap: 8 }}>
            {recents.length > 0 ? (
              <button
                type="button"
                className="page-btn"
                style={{ margin: 0, padding: "4px 10px", fontSize: 12 }}
                onClick={handleClearRecents}
              >
                {/* // i18n-ignore: personal template library UI labels */}
                Clear recents
              </button>
            ) : null}
            <button
              type="button"
              className="page-btn"
              style={{ margin: 0, padding: "4px 10px", fontSize: 12, color: "var(--red)" }}
              onClick={handleClearAll}
            >
              {/* // i18n-ignore: personal template library UI labels */}
              Clear all
            </button>
          </div>
        ) : null}
      </div>

      {!effectiveAddress ? (
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>
          {/* // i18n-ignore: personal template library UI labels */}
          Connect your wallet to save favourite templates and track recently used templates on this network.
          Only template IDs, versions, and token addresses are stored locally.
        </p>
      ) : (
        <>
          <div
            style={{
              display: "flex",
              gap: 8,
              flexWrap: "wrap",
              alignItems: "center",
              marginBottom: 12,
            }}
          >
            <input
              type="number"
              min="0"
              // i18n-ignore: personal template library UI labels
              aria-label="Template ID"
              // i18n-ignore: personal template library UI labels
              placeholder="Template ID"
              value={lookupId}
              onChange={(e) => {
                setLookupId(e.target.value);
                setLookupError(null);
              }}
              disabled={lookupBusy}
              style={{ width: 130, margin: 0, padding: "5px 8px", fontSize: 12 }}
            />
            <input
              type="number"
              min="1"
              // i18n-ignore: personal template library UI labels
              aria-label="Template version"
              // i18n-ignore: personal template library UI labels
              placeholder="Version (latest)"
              value={lookupVersion}
              onChange={(e) => {
                setLookupVersion(e.target.value);
                setLookupError(null);
              }}
              disabled={lookupBusy}
              style={{ width: 130, margin: 0, padding: "5px 8px", fontSize: 12 }}
            />
            {onSelectTemplate ? (
              <button
                type="button"
                className="page-btn"
                style={{ margin: 0, padding: "5px 10px", fontSize: 12 }}
                disabled={lookupBusy}
                onClick={() => void handleLookupTemplate("use")}
              >
                {lookupBusy ? "Loading…" : "Load Template"}
              </button>
            ) : null}
            <button
              type="button"
              className="page-btn"
              style={{ margin: 0, padding: "5px 10px", fontSize: 12 }}
              disabled={lookupBusy}
              onClick={() => void handleLookupTemplate("pin")}
            >
              {/* // i18n-ignore: personal template library UI labels */}
              ★ Pin Template
            </button>
          </div>
          {lookupError ? (
            <p className="err" role="alert" style={{ fontSize: 12, margin: "0 0 10px 0" }}>
              {lookupError}
            </p>
          ) : null}

          {entries.length === 0 ? (
            <p className="muted" style={{ fontSize: 13, margin: 0 }}>
              {/* // i18n-ignore: personal template library UI labels */}
              No favourite or recent templates saved for this wallet yet. Load or pin an approved template
              above to add it to your shortlist.
            </p>
          ) : (
            <div style={{ display: "grid", gap: 14 }}>
              {favourites.length > 0 ? (
                <div>
                  <h3 style={{ fontSize: 13, margin: "0 0 8px 0", color: "var(--text)" }}>
                    {/* // i18n-ignore: personal template library UI labels */}
                    Favourites ({favourites.length})
                  </h3>
                  <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 }}>
                    {favourites.map(renderEntry)}
                  </ul>
                </div>
              ) : null}

              {recents.length > 0 ? (
                <div>
                  <h3 style={{ fontSize: 13, margin: "0 0 8px 0", color: "var(--text)" }}>
                    {/* // i18n-ignore: personal template library UI labels */}
                    Recents ({recents.length})
                  </h3>
                  <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 }}>
                    {recents.map(renderEntry)}
                  </ul>
                </div>
              ) : null}
            </div>
          )}
        </>
      )}
    </section>
  );
}
