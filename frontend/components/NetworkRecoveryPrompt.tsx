"use client";

/**
 * Wrong-network recovery modal (issue #905).
 *
 * Rendered globally inside `<WalletProvider>` so any guarded signing flow
 * (create, top-up, cancel, withdraw, claim-all, governance, tx-builder)
 * pauses cleanly without unmounting the underlying form. Once the user
 * switches their wallet to the app's network — detected automatically via
 * polling / window focus or via the manual "Re-check" button — the prompt
 * clears and signing unblocks without a page reload.
 */

import { useCallback, useEffect, useId, useRef, useSyncExternalStore } from "react";
import { useT } from "@/lib/i18n/provider";
import {
  defaultNetworkRecoveryStore,
  mismatchSafetyNote,
  networkDisplayName,
  walletSwitchSteps,
  type NetworkRecoveryState,
  type NetworkRecoveryStore,
  type PreSignGuardResult,
} from "@/lib/network";
import { useModalFocus } from "@/lib/use-modal-focus";

const SERVER_SNAPSHOT: NetworkRecoveryState = {
  status: "idle",
  mismatch: null,
  walletId: "freighter",
  walletName: "Freighter",
  checkError: null,
  lastCheckedAt: null,
};
const getServerSnapshot = () => SERVER_SNAPSHOT;

export interface NetworkRecoveryPromptProps {
  store?: NetworkRecoveryStore;
  /** Runs the live pre-sign network (+ account) probe. */
  onProbe: () => Promise<PreSignGuardResult>;
  /**
   * Whether the active wallet supports silent background polling (true for
   * Freighter, false for popup-based Albedo).
   */
  supportsPolling?: boolean;
  /** Polling interval in ms when `supportsPolling` is true. */
  pollIntervalMs?: number;
}

export default function NetworkRecoveryPrompt({
  store = defaultNetworkRecoveryStore,
  onProbe,
  supportsPolling = true,
  pollIntervalMs = 2000,
}: NetworkRecoveryPromptProps) {
  const t = useT();
  const state = useSyncExternalStore(
    store.subscribe,
    store.getState,
    getServerSnapshot
  );

  const isOpen =
    (state.status === "blocked" || state.status === "checking") &&
    state.mismatch !== null;
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descId = useId();

  const handleCancel = useCallback(() => {
    store.cancel();
  }, [store]);

  useModalFocus(dialogRef, isOpen, handleCancel);

  const handleManualRecheck = useCallback(() => {
    void store.recheck(onProbe, { silent: false });
  }, [store, onProbe]);

  // Auto-detect network switches without a page reload (polling + focus).
  // Debounced via the store's monotonic sequence counter so rapid toggling
  // never causes a flickering loop or duplicate prompts.
  useEffect(() => {
    if (!isOpen || !supportsPolling) return;

    const silentCheck = () => {
      void store.recheck(onProbe, { silent: true });
    };

    const timer = window.setInterval(silentCheck, pollIntervalMs);
    const onFocus = () => silentCheck();
    const onVisibility = () => {
      if (document.visibilityState === "visible") silentCheck();
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [isOpen, supportsPolling, pollIntervalMs, store, onProbe]);

  if (!isOpen || !state.mismatch) return null;

  const { mismatch, walletId, walletName, status, checkError } = state;
  const appNetwork = networkDisplayName(mismatch.appLabel);
  const walletNetwork = networkDisplayName(mismatch.walletLabel);
  const steps = walletSwitchSteps(mismatch, walletId);
  const safetyNote = mismatchSafetyNote(mismatch);
  const checking = status === "checking";

  return (
    <div
      className="wallet-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleCancel();
      }}
    >
      <div
        ref={dialogRef}
        className="wallet-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        style={{ maxWidth: 480 }}
      >
        <div className="wallet-modal-header">
          <h2 id={titleId} className="wallet-modal-title">
            {t("networkRecovery.title", { wallet: walletName, appNetwork })}
          </h2>
          <button
            type="button"
            className="wallet-modal-close"
            onClick={handleCancel}
            aria-label={t("networkRecovery.cancel")}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>

        <p id={descId} className="wallet-modal-subtitle">
          {t("networkRecovery.subtitle", {
            wallet: walletName,
            walletNetwork,
            appNetwork,
          })}
        </p>

        <p className="warn" role="note" style={{ marginBottom: 12 }}>
          {safetyNote}
        </p>

        {mismatch.walletLabel === "unknown" && mismatch.walletPassphrase && (
          <div className="card" style={{ margin: "12px 0", padding: "10px 12px" }}>
            <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
              {t("networkRecovery.passphraseLabel")}
            </div>
            <code className="mono" style={{ wordBreak: "break-all", fontSize: 12 }}>
              {mismatch.walletPassphrase}
            </code>
          </div>
        )}

        <div style={{ marginBottom: 14 }}>
          <strong style={{ display: "block", marginBottom: 6, fontSize: 14 }}>
            {t("networkRecovery.stepsHeading")}
          </strong>
          <ol style={{ margin: 0, paddingLeft: 20, fontSize: 14, lineHeight: 1.5 }}>
            {steps.map((step, idx) => (
              <li key={idx} style={{ marginBottom: 4 }}>
                {step}
              </li>
            ))}
          </ol>
        </div>

        {checkError && (
          <p className="err" role="alert" style={{ marginBottom: 12 }}>
            {t("networkRecovery.checkFailed", { reason: checkError })}
          </p>
        )}

        <div className="row" style={{ gap: 10, justifyContent: "flex-end" }}>
          <button
            type="button"
            className="secondary"
            onClick={handleCancel}
            disabled={checking}
          >
            {t("networkRecovery.cancel")}
          </button>
          <button
            type="button"
            onClick={handleManualRecheck}
            disabled={checking}
          >
            {checking
              ? t("networkRecovery.checking")
              : walletId === "albedo"
                ? t("networkRecovery.recheckAlbedo")
                : t("networkRecovery.recheck")}
          </button>
        </div>

        {supportsPolling && (
          <p className="wallet-modal-footer" style={{ marginTop: 12 }}>
            {t("networkRecovery.autoDetect", { appNetwork })}
          </p>
        )}
      </div>
    </div>
  );
}
