"use client";

import { useId, useState } from "react";
import { formatAmount } from "@/lib/format";
import {
  computeCashOutPresets,
  computePresetAmount,
  validateCashOutAmount,
  type AnchorLimits,
  type PresetPercent,
} from "@/lib/offramp/amount";

export interface CashOutAmountStepProps {
  /** Live accrued balance in smallest units (null while loading). */
  available: bigint | null;
  /** Asset decimal places reported by the token contract. */
  decimals: number;
  /** Asset code/symbol shown in copy. */
  code: string;
  /** Limits from the selected anchor's reported terms, in smallest units. */
  anchorLimits?: AnchorLimits | null;
  /** Current amount text (human-readable decimal string). */
  amount: string;
  onAmountChange: (value: string) => void;
  /** Accessible label for the amount input. */
  inputLabel?: string;
  inputId?: string;
  disabled?: boolean;
}

/**
 * Cash-out amount step: 25/50/75/100% presets (plus anchor min/max shortcuts
 * when limits exist), manual entry, and live validation copy. Presets only
 * prefill the amount field; manual entry shares the same validation path.
 */
export default function CashOutAmountStep({
  available,
  decimals,
  code,
  anchorLimits = null,
  amount,
  onAmountChange,
  inputLabel = "Cash-out amount",
  inputId,
  disabled = false,
}: CashOutAmountStepProps) {
  const generatedId = useId();
  const resolvedInputId = inputId ?? generatedId;
  const errorId = useId();
  const hintId = useId();
  const presetDisabledId = useId();
  const [selectedPreset, setSelectedPreset] = useState<PresetPercent | null>(
    null
  );

  const terms = {
    decimals,
    code,
    minAmount: anchorLimits?.minAmount ?? null,
    maxAmount: anchorLimits?.maxAmount ?? null,
  };

  const presetResult =
    available === null
      ? {
          presets: [],
          allDisabled: true,
          disabledReason: "Loading the accrued balance…",
          shortfall: null,
        }
      : computeCashOutPresets(available, terms);

  const validation = validateCashOutAmount(
    amount,
    available,
    terms
  );

  const handlePresetClick = (percent: PresetPercent) => {
    if (available === null) return;
    // Compute at click time from the latest live accrued figure.
    const presetAmount = computePresetAmount(available, percent, terms);
    setSelectedPreset(percent);
    onAmountChange(formatAmount(presetAmount, decimals));
  };

  const handleManualChange = (value: string) => {
    // Editing after a preset clears the preset selection.
    setSelectedPreset(null);
    onAmountChange(value);
  };

  const describedBy = [
    hintId,
    validation.error ? errorId : null,
    presetResult.allDisabled && presetResult.disabledReason
      ? presetDisabledId
      : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div>
      <div
        role="group"
        // i18n-ignore: cash-out amount presets UI
        aria-label="Cash-out amount presets"
        className="row"
      >
        {presetResult.presets.map((preset) => {
          const formatted = formatAmount(preset.amount, decimals);
          const pressed =
            preset.percent !== null &&
            selectedPreset === preset.percent &&
            amount === formatted;
          return (
            <button
              key={`${preset.kind}-${preset.label}-${preset.amount.toString()}`}
              type="button"
              aria-pressed={pressed}
              aria-label={`${preset.label}: ${formatted} ${code}`}
              title={
                preset.capped
                  ? `${formatted} ${code} (capped at anchor max)`
                  : `${formatted} ${code}`
              }
              disabled={disabled || preset.disabled}
              onClick={() => {
                if (preset.percent !== null) {
                  handlePresetClick(preset.percent);
                } else {
                  setSelectedPreset(null);
                  onAmountChange(formatAmount(preset.amount, decimals));
                }
              }}
            >
              {preset.label}
            </button>
          );
        })}
      </div>

      {presetResult.allDisabled && presetResult.disabledReason && (
        <p id={presetDisabledId} className="muted" role="status">
          {presetResult.disabledReason}
        </p>
      )}

      <div className="row">
        <label htmlFor={resolvedInputId} className="sr-only">
          {inputLabel}
        </label>
        <input
          id={resolvedInputId}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          placeholder={`amount in ${code}`}
          value={amount}
          onChange={(event) => handleManualChange(event.target.value)}
          disabled={disabled}
          aria-describedby={describedBy || undefined}
          aria-invalid={validation.error ? true : undefined}
        />
        <span id={hintId} className="sr-only">
          // i18n-ignore: cash-out amount presets UI
          Enter an amount in {code}. Presets fill this field but do not submit
          it. The amount is checked against the accrued balance and the
          selected anchor&rsquo;s limits.
        </span>
      </div>

      {validation.error && validation.state !== "empty" && (
        <p id={errorId} className="err" role="alert">
          {validation.error}
        </p>
      )}
      {validation.warning && (
        <p className="warn" role="note">
          <span aria-hidden="true">⚠</span>
          <span>{validation.warning}</span>
        </p>
      )}
    </div>
  );
}
