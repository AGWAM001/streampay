import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PRESET_PERCENTS,
  computeCashOutPresets,
  computePresetAmount,
  confirmCashOutAmount,
  parseAmountToUnits,
  validateCashOutAmount,
} from "./amount.ts";

const XLM = { decimals: 7, code: "XLM", minAmount: null, maxAmount: null };

describe("cash-out preset computation", () => {
  it("computes 25/50/75/100% from accrued with exact integer math", () => {
    const accrued = 9_999_999n;
    assert.equal(computePresetAmount(accrued, 25), 2_499_999n);
    assert.equal(computePresetAmount(accrued, 50), 4_999_999n);
    assert.equal(computePresetAmount(accrued, 75), 7_499_999n);
    assert.equal(computePresetAmount(accrued, 100), accrued);
  });

  it("floors to the asset's reported precision, never rounding up", () => {
    // 6-decimal asset: 1.000001 -> 25% floors at the 6th decimal.
    const usdc6 = { decimals: 6, code: "USDC", minAmount: null, maxAmount: null };
    assert.equal(computePresetAmount(1_000_001n, 25), 250_000n);
    const presets6 = computeCashOutPresets(1_000_001n, usdc6);
    assert.deepEqual(
      presets6.presets.map((p) => p.amount),
      [250_000n, 500_000n, 750_000n, 1_000_001n]
    );

    // 2-decimal asset: 1.01 -> 25% floors to 0.25, not 0.2525.
    const fiat2 = { decimals: 2, code: "USD", minAmount: null, maxAmount: null };
    assert.equal(computePresetAmount(101n, 25), 25n);
    assert.equal(computePresetAmount(3n, 25), 0n);
    const presets2 = computeCashOutPresets(101n, fiat2);
    assert.deepEqual(
      presets2.presets.map((p) => p.amount),
      [25n, 50n, 75n, 101n]
    );

    // 0-decimal asset stays whole.
    const zeroDec = { decimals: 0, code: "NFT", minAmount: null, maxAmount: null };
    assert.equal(computePresetAmount(7n, 50), 3n);
    assert.equal(computePresetAmount(1n, 100), 1n);
    assert.ok(PRESET_PERCENTS.length === 4);
    assert.equal(computeCashOutPresets(1n, zeroDec).presets[0].amount, 0n);
  });

  it("caps presets at anchor max_amount and never exceeds accrued", () => {
    const accrued = 10_000n;
    const max = 6_000n;
    assert.equal(
      computePresetAmount(accrued, 75, { maxAmount: max }),
      max
    );
    assert.equal(
      computePresetAmount(accrued, 100, { maxAmount: max }),
      max
    );
    assert.equal(
      computePresetAmount(accrued, 100, { maxAmount: 50_000n }),
      accrued
    );
  });

  it("collapses max-capped presets without duplicates when max < 25% of accrued", () => {
    const result = computeCashOutPresets(10_000n, {
      decimals: 2,
      code: "USDC",
      minAmount: null,
      maxAmount: 2_000n,
    });
    assert.equal(result.presets.length, 1);
    assert.equal(result.presets[0].amount, 2_000n);
    assert.equal(result.presets[0].capped, true);
    assert.equal(result.allDisabled, false);
  });

  it("adds anchor min/max shortcuts and skips duplicates", () => {
    const result = computeCashOutPresets(10_000n, {
      decimals: 2,
      code: "USDC",
      minAmount: 1_500n,
      maxAmount: 8_000n,
    });
    // 25%=2500, 50%=5000, 75%=7500, 100% capped to 8000, min=1500,
    // max shortcut = 8000 duplicates the capped 100% preset.
    assert.deepEqual(
      result.presets.map((p) => [p.kind, p.amount]),
      [
        ["percent", 2_500n],
        ["percent", 5_000n],
        ["percent", 7_500n],
        ["percent", 8_000n],
        ["min", 1_500n],
      ]
    );
  });

  it("disables all presets and shows the shortfall when accrued is below anchor min", () => {
    const result = computeCashOutPresets(5_000n, {
      decimals: 2,
      code: "USDC",
      minAmount: 10_000n,
      maxAmount: null,
    });
    assert.equal(result.allDisabled, true);
    assert.equal(result.shortfall, 5_000n);
    assert.match(result.disabledReason ?? "", /below the anchor minimum/i);
    assert.match(result.disabledReason ?? "", /Short by 50 USDC/);
    assert.ok(result.presets.every((p) => p.disabled));
  });
});

describe("cash-out validation states", () => {
  const terms = {
    decimals: 2,
    code: "USDC",
    minAmount: 1_000n,
    maxAmount: 9_900n,
  };

  it("accepts a valid amount without warnings", () => {
    const res = validateCashOutAmount("40", 10_000n, terms);
    assert.equal(res.valid, true);
    assert.equal(res.state, "ok");
    assert.equal(res.amount, 4_000n);
    assert.equal(res.warning, undefined);
    assert.equal(res.dustRemainder, null);
  });

  it("blocks below anchor min with accurate copy", () => {
    const res = validateCashOutAmount("5", 10_000n, terms);
    assert.equal(res.valid, false);
    assert.equal(res.state, "below-min");
    assert.equal(res.error, "Amount is below the anchor minimum of 10 USDC.");
  });

  it("blocks above anchor max with accurate copy", () => {
    const res = validateCashOutAmount("99.5", 10_000n, terms);
    assert.equal(res.valid, false);
    assert.equal(res.state, "above-max");
    assert.equal(res.error, "Amount is above the anchor maximum of 99 USDC.");
  });

  it("blocks above accrued including an over-estimated race balance", () => {
    // Live estimate was 90, fresh confirmation read is only 30.
    const live = validateCashOutAmount("90", 10_000n, terms);
    assert.equal(live.valid, true);
    const confirm = confirmCashOutAmount(live.amount, 3_000n, terms);
    assert.equal(confirm.valid, false);
    assert.equal(confirm.state, "above-accrued");
    assert.equal(
      confirm.error,
      "Amount exceeds the accrued balance of 30 USDC. Re-enter an amount within the accrued balance."
    );
  });

  it("warns when the chosen amount strands a sub-min remainder", () => {
    const res = validateCashOutAmount("95", 10_000n, terms);
    assert.equal(res.valid, true);
    assert.equal(res.dustRemainder, 500n);
    assert.match(res.warning ?? "", /leaves 5 USDC/);
    assert.match(res.warning ?? "", /cannot be cashed out alone/);
  });

  it("does not warn for a zero remainder (100% cash-out)", () => {
    const res = validateCashOutAmount("100", 10_000n, {
      ...terms,
      maxAmount: 10_000n,
    });
    assert.equal(res.valid, true);
    assert.equal(res.warning, undefined);
    assert.equal(res.dustRemainder, null);
  });

  it("parses decimal strings exactly with no float drift", () => {
    assert.deepEqual(parseAmountToUnits("0.1", 7), {
      kind: "ok",
      amount: 1_000_000n,
    });
    assert.deepEqual(parseAmountToUnits("1.2345678", 7), {
      kind: "ok",
      amount: 12_345_678n,
    });
    assert.deepEqual(parseAmountToUnits("12345678901234567890.1234567", 7), {
      kind: "ok",
      amount: 123_456_789_012_345_678_901_234_567n,
    });
  });

  it("rejects too-precise manual input for non-7-decimal assets", () => {
    const res = validateCashOutAmount("1.234", 10_000n, {
      ...terms,
      decimals: 2,
    });
    assert.equal(res.valid, false);
    assert.equal(res.state, "too-precise");
    assert.match(res.error ?? "", /at most 2 decimal places/);
  });

  it("rejects empty, malformed, negative and zero input", () => {
    assert.equal(validateCashOutAmount("", 10_000n, terms).state, "empty");
    assert.equal(validateCashOutAmount("abc", 10_000n, terms).state, "invalid");
    assert.equal(validateCashOutAmount("-1", 10_000n, terms).state, "invalid");
    assert.equal(validateCashOutAmount("0", 10_000n, terms).state, "zero");
  });

  it("uses integer smallest-unit amounts end-to-end", () => {
    const res = validateCashOutAmount("0.29", 10_000n, {
      decimals: 2,
      code: "USDC",
      minAmount: null,
      maxAmount: null,
    });
    assert.equal(res.amount, 29n);
    assert.equal(XLM.decimals, 7);
  });
});
