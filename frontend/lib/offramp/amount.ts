/**
 * Pure cash-out preset and validation logic for the off-ramp amount step.
 *
 * Every amount is an integer in the asset's smallest unit (stroops for XLM,
 * 10^-decimals for any SAC/SEP-41 token). No amount is ever parsed, divided or
 * formatted through a JavaScript number, so there is no float drift.
 *
 * Anchor limits are the selected anchor's reported terms, normalised to the
 * same smallest-unit integers. StreamPay never custodies fiat or KYC data;
 * presets only prefill the amount field.
 */

import { formatAmount } from "../format.ts";

export const PRESET_PERCENTS = [25, 50, 75, 100] as const;
export type PresetPercent = (typeof PRESET_PERCENTS)[number];

/** Anchor-reported limits, already normalised to the asset's smallest unit. */
export interface AnchorLimits {
  minAmount: bigint | null;
  maxAmount: bigint | null;
}

export interface CashOutTerms extends AnchorLimits {
  /** Asset decimal places reported by the token contract. */
  decimals: number;
  /** Asset symbol/code used in copy. */
  code: string;
}

export type CashOutPresetKind = "percent" | "min" | "max";

export interface CashOutPreset {
  kind: CashOutPresetKind;
  /** Present only on percentage presets. */
  percent: PresetPercent | null;
  label: string;
  /** Amount in smallest units, floored to asset precision and capped at max. */
  amount: bigint;
  disabled: boolean;
  /** True when anchor max_amount capped the computed amount. */
  capped: boolean;
  /** Why this preset cannot be used, when disabled. */
  reason?: string;
}

export interface CashOutPresetResult {
  presets: CashOutPreset[];
  allDisabled: boolean;
  /** Explanation shown when every preset is disabled. */
  disabledReason: string | null;
  /** min_amount - accrued when accrued is below the anchor minimum. */
  shortfall: bigint | null;
}

export type CashOutValidationState =
  | "empty"
  | "invalid"
  | "too-precise"
  | "zero"
  | "below-min"
  | "above-max"
  | "above-accrued"
  | "ok";

export interface CashOutValidation {
  valid: boolean;
  state: CashOutValidationState;
  /** Parsed amount in smallest units (0n when input is empty/invalid). */
  amount: bigint;
  error?: string;
  /** Non-blocking dust-remainder warning. */
  warning?: string;
  /** Sub-minimum remainder left behind, when one exists. */
  dustRemainder: bigint | null;
}

function fmtUnits(raw: bigint, terms: Pick<CashOutTerms, "decimals" | "code">): string {
  return `${formatAmount(raw, terms.decimals)} ${terms.code}`;
}

function positiveOrZero(value: bigint | null | undefined): bigint {
  if (value === null || value === undefined || value < 0n) return 0n;
  return value;
}

/**
 * Compute one preset amount in smallest units.
 *
 * The percentage is applied with integer math and floored at the smallest
 * unit the asset supports. The result is then capped at anchor max_amount, so
 * a preset can never round up past accrued or past the anchor limit.
 */
export function computePresetAmount(
  accrued: bigint,
  percent: PresetPercent,
  limits: Partial<AnchorLimits> = {}
): bigint {
  const safeAccrued = positiveOrZero(accrued);
  let amount = (safeAccrued * BigInt(percent)) / 100n;
  const max = limits.maxAmount;
  if (max !== null && max !== undefined && amount > max) {
    amount = positiveOrZero(max);
  }
  return amount;
}

/**
 * Build the preset row from the live accrued balance and the selected anchor
 * limits. Duplicate amounts collapse (for example when anchor max is below
 * 25% of accrued, every percentage preset becomes the same capped value).
 */
export function computeCashOutPresets(
  accrued: bigint,
  terms: Pick<CashOutTerms, "decimals" | "code" | "minAmount" | "maxAmount">
): CashOutPresetResult {
  const safeAccrued = positiveOrZero(accrued);
  const min = terms.minAmount;
  const max = terms.maxAmount;
  const shortfall =
    min !== null && min > 0n && safeAccrued < min ? min - safeAccrued : null;

  const isDisabled = (amount: bigint): boolean =>
    amount <= 0n || (min !== null && amount < min);

  const reasonFor = (amount: bigint): string | undefined => {
    if (amount <= 0n) return "Nothing has accrued for this preset yet.";
    if (min !== null && amount < min) {
      return `Below the anchor minimum of ${fmtUnits(min, terms)}.`;
    }
    return undefined;
  };

  const candidates: CashOutPreset[] = PRESET_PERCENTS.map((percent) => {
    const uncapped = (safeAccrued * BigInt(percent)) / 100n;
    const amount = computePresetAmount(safeAccrued, percent, { maxAmount: max });
    const capped =
      max !== null && uncapped > max && amount === positiveOrZero(max);
    return {
      kind: "percent",
      percent,
      label: `${percent}%`,
      amount,
      disabled: isDisabled(amount),
      capped,
      reason: reasonFor(amount),
    };
  });

  // Anchor min/max shortcuts (description requirement). They use the same
  // floor/cap rules and are skipped when they would duplicate a percentage.
  if (min !== null && min > 0n) {
    const cappedAtMax = max !== null && min > max;
    const aboveAccrued = min > safeAccrued;
    const disabled = cappedAtMax || aboveAccrued || isDisabled(min);
    candidates.push({
      kind: "min",
      percent: null,
      label: "Anchor min",
      amount: min,
      disabled,
      capped: false,
      reason: cappedAtMax
        ? "Anchor minimum exceeds its maximum."
        : aboveAccrued
        ? `Exceeds the accrued balance of ${fmtUnits(safeAccrued, terms)}.`
        : reasonFor(min),
    });
  }
  if (max !== null && max > 0n) {
    const amount = max < safeAccrued ? max : safeAccrued;
    candidates.push({
      kind: "max",
      percent: null,
      label: "Anchor max",
      amount,
      disabled: isDisabled(amount) || (min !== null && max < min),
      capped: amount === max,
      reason:
        min !== null && max < min
          ? "Anchor maximum is below its minimum."
          : reasonFor(amount),
    });
  }

  const seen = new Set<string>();
  const presets = candidates.filter((preset) => {
    const key = preset.amount.toString();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const allDisabled = presets.every((preset) => preset.disabled);
  let disabledReason: string | null = null;
  if (allDisabled) {
    if (min !== null && min > 0n && safeAccrued < min) {
      disabledReason = `Accrued balance of ${fmtUnits(
        safeAccrued,
        terms
      )} is below the anchor minimum of ${fmtUnits(
        min,
        terms
      )}. Short by ${fmtUnits(shortfall ?? 0n, terms)}.`;
    } else if (safeAccrued <= 0n) {
      disabledReason = "Nothing has accrued yet.";
    } else if (min !== null) {
      disabledReason = `No preset reaches the anchor minimum of ${fmtUnits(
        min,
        terms
      )}.`;
    } else {
      disabledReason = "No cash-out presets are available.";
    }
  }

  return { presets, allDisabled, disabledReason, shortfall };
}

type ParsedInput =
  | { kind: "ok"; amount: bigint }
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "too-precise" };

/**
 * Parse a human-readable decimal amount string into the asset's smallest
 * unit using string/BigInt math only.
 */
export function parseAmountToUnits(input: string, decimals: number): ParsedInput {
  const trimmed = input.trim();
  if (trimmed === "") return { kind: "empty" };
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return { kind: "invalid" };

  const [whole, frac = ""] = trimmed.split(".");
  if (frac.length > decimals) return { kind: "too-precise" };

  const scale = 10n ** BigInt(Math.max(0, decimals));
  const wholeUnits = BigInt(whole) * scale;
  const fracUnits =
    frac.length > 0 ? BigInt(frac.padEnd(decimals, "0")) : 0n;
  return { kind: "ok", amount: wholeUnits + fracUnits };
}

export interface ValidateCashOutOptions extends Partial<AnchorLimits> {
  decimals: number;
  code: string;
}

/**
 * Validate an amount (manual entry or preset) against the current accrued
 * balance and anchor limits. Used both live and again at confirmation with a
 * freshly read accrued balance.
 */
export function validateCashOutAmount(
  input: string | bigint,
  accrued: bigint | null,
  options: ValidateCashOutOptions
): CashOutValidation {
  const parsed: ParsedInput =
    typeof input === "bigint"
      ? { kind: "ok", amount: input }
      : parseAmountToUnits(input, options.decimals);

  if (parsed.kind === "empty") {
    return {
      valid: false,
      state: "empty",
      amount: 0n,
      error: "Enter a cash-out amount.",
      dustRemainder: null,
    };
  }
  if (parsed.kind === "invalid") {
    return {
      valid: false,
      state: "invalid",
      amount: 0n,
      error: "Enter a valid amount using digits and a decimal point.",
      dustRemainder: null,
    };
  }
  if (parsed.kind === "too-precise") {
    return {
      valid: false,
      state: "too-precise",
      amount: 0n,
      error: `This asset has at most ${options.decimals} decimal places.`,
      dustRemainder: null,
    };
  }

  const amount = parsed.amount;
  const min = options.minAmount ?? null;
  const max = options.maxAmount ?? null;

  if (amount <= 0n) {
    return {
      valid: false,
      state: "zero",
      amount,
      error: "Cash-out amount must be greater than zero.",
      dustRemainder: null,
    };
  }

  if (accrued !== null && amount > accrued) {
    return {
      valid: false,
      state: "above-accrued",
      amount,
      error: `Amount exceeds the accrued balance of ${fmtUnits(
        accrued,
        options
      )}. Re-enter an amount within the accrued balance.`,
      dustRemainder: null,
    };
  }

  if (min !== null && amount < min) {
    return {
      valid: false,
      state: "below-min",
      amount,
      error: `Amount is below the anchor minimum of ${fmtUnits(min, options)}.`,
      dustRemainder: null,
    };
  }

  if (max !== null && amount > max) {
    return {
      valid: false,
      state: "above-max",
      amount,
      error: `Amount is above the anchor maximum of ${fmtUnits(max, options)}.`,
      dustRemainder: null,
    };
  }

  let warning: string | undefined;
  let dustRemainder: bigint | null = null;
  if (accrued !== null && min !== null && min > 0n) {
    const remainder = accrued - amount;
    if (remainder > 0n && remainder < min) {
      dustRemainder = remainder;
      warning = `This leaves ${fmtUnits(
        remainder,
        options
      )}, below the anchor minimum of ${fmtUnits(
        min,
        options
      )}. That remainder cannot be cashed out alone.`;
    }
  }

  return {
    valid: true,
    state: "ok",
    amount,
    warning,
    dustRemainder,
  };
}

/** Series of states to confirm against a fresh read at confirmation time. */
export function confirmCashOutAmount(
  amount: bigint,
  freshAccrued: bigint,
  options: ValidateCashOutOptions
): CashOutValidation {
  return validateCashOutAmount(amount, freshAccrued, options);
}
