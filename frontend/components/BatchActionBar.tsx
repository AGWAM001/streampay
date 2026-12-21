"use client";

import { type InvalidationNotice, type BatchActionType } from "@/lib/batch";
import { useT } from "@/lib/i18n/provider";

export interface BatchActionBarProps {
  selectedCount: number;
  invalidatedNotices: InvalidationNotice[];
  onClearInvalidated: () => void;
  onDeselectAll: () => void;
  onTriggerBatchAction: (action: BatchActionType) => void;
  /** Optional bulk pause/resume entry points (#853); omitted = not offered. */
  onTriggerStatusAction?: (action: "pause" | "resume") => void;
  isSimulating?: boolean;
}

export default function BatchActionBar({
  selectedCount,
  invalidatedNotices,
  onClearInvalidated,
  onDeselectAll,
  onTriggerBatchAction,
  onTriggerStatusAction,
  isSimulating = false,
}: BatchActionBarProps) {
  const t = useT();
  if (selectedCount === 0 && invalidatedNotices.length === 0) {
    return null;
  }

  return (
    <div className="batch-container" aria-label={t("batchAction.barAria")}>
      {invalidatedNotices.length > 0 && (
        <div className="batch-warning" role="alert">
          <div className="batch-warning-header">
            <strong>{t("batchAction.warning")}</strong>
            <button
              type="button"
              className="btn-text"
              onClick={onClearInvalidated}
              aria-label={t("batchAction.dismissWarning")}
            >
              ✕
            </button>
          </div>
          <ul className="batch-warning-list">
            {invalidatedNotices.map((notice) => (
              <li key={notice.id}>{notice.reason}</li>
            ))}
          </ul>
        </div>
      )}

      {selectedCount > 0 && (
        <div className="batch-action-bar">
          <div className="batch-summary">
            <span className="batch-badge">{selectedCount}</span>
            <span className="batch-text">
              {t("batchAction.selected", { count: selectedCount })}
            </span>
          </div>

          <div className="batch-actions">
            <button
              type="button"
              className="btn-batch btn-withdraw"
              disabled={isSimulating}
              onClick={() => onTriggerBatchAction("withdraw_max")}
              title={t("batchAction.withdrawMaxTitle")}
            >
              {isSimulating ? t("batchAction.simulating") : t("batchAction.withdrawMax", { count: selectedCount })}
            </button>

            <button
              type="button"
              className="btn-batch btn-cancel"
              disabled={isSimulating}
              onClick={() => onTriggerBatchAction("cancel")}
              title={t("batchAction.cancelTitle")}
            >
              {isSimulating ? t("batchAction.simulating") : t("batchAction.cancel", { count: selectedCount })}
            </button>

            {onTriggerStatusAction && (
              <>
                <button
                  type="button"
                  className="btn-batch"
                  disabled={isSimulating}
                  onClick={() => onTriggerStatusAction("pause")}
                  title={t("batchAction.pauseTitle")}
                >
                  {t("batchAction.pause", { count: selectedCount })}
                </button>
                <button
                  type="button"
                  className="btn-batch"
                  disabled={isSimulating}
                  onClick={() => onTriggerStatusAction("resume")}
                  title={t("batchAction.resumeTitle")}
                >
                  {t("batchAction.resume", { count: selectedCount })}
                </button>
              </>
            )}

            <button
              type="button"
              className="btn-batch btn-clear"
              onClick={onDeselectAll}
            >
              {t("batchAction.deselectAll")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
