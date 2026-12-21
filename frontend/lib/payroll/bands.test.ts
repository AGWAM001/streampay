import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  checkSalaryBands,
  describeTypoMagnitude,
  formatBandWarningText,
  isSubmitBlockedByBands,
  normalizeRateToPeriod,
  PERIOD_SECONDS,
  selectMatchingBand,
  validateSalaryBand,
  type SalaryBand,
} from "./bands.ts";
import { createBandId, removeBand, upsertBand } from "./bands.ts";

const band = (overrides: Partial<SalaryBand> = {}): SalaryBand => ({
  id: "band-1",
  role: "Engineer",
  asset: "USDC",
  period: "monthly",
  min: "1000",
  max: "2592000",
  createdAt: 1,
  ...overrides,
});

describe("normalizeRateToPeriod", () => {
  it("uses documented period lengths", () => {
    assert.equal(PERIOD_SECONDS.per_second, 1n);
    assert.equal(PERIOD_SECONDS.hourly, 3600n);
    assert.equal(PERIOD_SECONDS.weekly, 604800n);
    assert.equal(PERIOD_SECONDS.monthly, 2592000n);
  });

  it("converts per-second rates to hourly, weekly and monthly", () => {
    assert.equal(normalizeRateToPeriod(5n, "per_second"), 5n);
    assert.equal(normalizeRateToPeriod(5n, "hourly"), 18_000n);
    assert.equal(normalizeRateToPeriod(5n, "weekly"), 3_024_000n);
    assert.equal(normalizeRateToPeriod(5n, "monthly"), 12_960_000n);
  });
});

describe("validateSalaryBand", () => {
  it("accepts a valid band", () => {
    assert.equal(
      validateSalaryBand({
        role: "Engineer",
        asset: "USDC",
        period: "monthly",
        min: "1000",
        max: "2000.50",
      }),
      null
    );
  });

  it("compares decimal bounds exactly when their scales differ", () => {
    const valid = validateSalaryBand({
      role: "Dev", asset: "USDC", period: "monthly", min: "1.5", max: "2",
    });
    assert.equal(valid, null);

    const invalid = validateSalaryBand({
      role: "Dev", asset: "USDC", period: "monthly", min: "2", max: "1.5",
    });
    assert.match(invalid!, /at least the minimum/);
  });

  it("rejects missing fields, non-positive values and inverted ranges", () => {
    assert.match(
      validateSalaryBand({
        role: "",
        asset: "USDC",
        period: "monthly",
        min: "1",
        max: "2",
      })!,
      /Role/
    );
    assert.match(
      validateSalaryBand({
        role: "Dev",
        asset: "USDC",
        period: "monthly",
        min: "0",
        max: "2",
      })!,
      /greater than zero/
    );
    assert.match(
      validateSalaryBand({
        role: "Dev",
        asset: "USDC",
        period: "monthly",
        min: "10",
        max: "5",
      })!,
      /at least the minimum/
    );
    assert.match(
      validateSalaryBand({
        role: "Dev",
        asset: "USDC",
        period: "monthly",
        min: "abc",
        max: "5",
      })!,
      /positive number/
    );
  });
});

describe("checkSalaryBands", () => {
  it("returns none when no bands are configured (no warnings, no UI noise)", () => {
    const result = checkSalaryBands({
      asset: "USDC",
      decimals: 6,
      ratePerSecond: 1_000_000n,
      bands: [],
    });
    assert.equal(result.status, "none");
    assert.equal(isSubmitBlockedByBands([result], false), false);
  });

  it("treats exact min and max boundaries as in-band", () => {
    const minResult = checkSalaryBands({
      asset: "USDC",
      decimals: 6,
      ratePerSecond: 1_000_000n, // 2,592,000 USDC / 30-day month
      bands: [band({ min: "2592000", max: "5184000" })],
    });
    assert.equal(minResult.status, "in_band");

    const maxResult = checkSalaryBands({
      asset: "USDC",
      decimals: 6,
      ratePerSecond: 2_000_000n, // 5,184,000 USDC / 30-day month
      bands: [band({ min: "2592000", max: "5184000" })],
    });
    assert.equal(maxResult.status, "in_band");
  });

  it("warns above max and reports entered value, band range and 10x typo magnitude", () => {
    const result = checkSalaryBands({
      asset: "USDC",
      decimals: 6,
      ratePerSecond: 10_000_000n, // 10 USDC/s = 25,920,000 USDC/month
      bands: [band()],
    });
    assert.equal(result.status, "out_of_band");
    if (result.status !== "out_of_band") return;
    assert.equal(result.direction, "above");
    assert.equal(result.magnitude, "10× band max");
    assert.equal(result.entered, "25920000 USDC monthly");
    assert.equal(result.range, "1000–2592000 USDC monthly");
    assert.match(result.periodNote, /30 days/);
    assert.match(result.periodNote, /2,592,000/);
    const text = formatBandWarningText(result);
    assert.match(text, /25920000 USDC monthly/);
    assert.match(text, /1000–2592000 USDC monthly/);
    assert.match(text, /10× band max/);
  });

  it("warns below min", () => {
    const result = checkSalaryBands({
      asset: "USDC",
      decimals: 6,
      ratePerSecond: 100n, // 259.2 USDC/month
      bands: [band({ min: "1000", max: "2592000" })],
    });
    assert.equal(result.status, "out_of_band");
    if (result.status !== "out_of_band") return;
    assert.equal(result.direction, "below");
    assert.match(result.magnitude, /below band min/);
  });

  it("gives an asset-mismatch note instead of comparing or converting", () => {
    const result = checkSalaryBands({
      asset: "XLM",
      decimals: 7,
      ratePerSecond: 10_000_000n,
      bands: [band({ asset: "USDC" })],
    });
    assert.equal(result.status, "asset_mismatch");
    if (result.status !== "asset_mismatch") return;
    assert.match(result.note, /USDC/);
    assert.match(result.note, /XLM/);
    assert.match(result.note, /no comparison/i);
  });

  it("compares only bands for the selected role", () => {
    const result = checkSalaryBands({
      asset: "USDC",
      decimals: 6,
      ratePerSecond: 10_000_000n,
      role: "Designer",
      bands: [band({ id: "b1", role: "Engineer" }), band({ id: "b2", role: "Designer", min: "10000000", max: "25920000" })],
    });
    assert.equal(result.status, "in_band");
  });

  it("uses deterministic precedence when multiple bands match role and asset", () => {
    const bands = [
      band({ id: "b-low", min: "100", max: "1000" }),
      band({ id: "b-high", min: "500", max: "2000" }),
      band({ id: "b-tie", min: "500", max: "2000" }),
    ];
    const selected = selectMatchingBand(bands, "USDC", "Engineer");
    assert.equal(selected?.id, "b-high");
  });
});

describe("describeTypoMagnitude", () => {
  it("formats large and small deviations", () => {
    assert.equal(describeTypoMagnitude("above", 2n, { num: 1n, scale: 0 }, 0), "2× band max");
    assert.equal(describeTypoMagnitude("above", 3n, { num: 2n, scale: 0 }, 0), "50% above band max");
    assert.equal(describeTypoMagnitude("above", 11n, { num: 10n, scale: 0 }, 0), "10% above band max");
    assert.equal(describeTypoMagnitude("below", 1n, { num: 10n, scale: 0 }, 0), "10× below band min");
  });
});

describe("isSubmitBlockedByBands", () => {
  it("blocks unacknowledged warnings and allows in-band values or acknowledged warnings", () => {
    const warning = checkSalaryBands({
      asset: "USDC",
      decimals: 6,
      ratePerSecond: 10_000_000n,
      bands: [band()],
    });
    const inBand = checkSalaryBands({
      asset: "USDC",
      decimals: 6,
      ratePerSecond: 1_000_000n,
      bands: [band({ min: "2592000", max: "5184000" })],
    });
    assert.equal(isSubmitBlockedByBands([warning], false), true);
    assert.equal(isSubmitBlockedByBands([warning], true), false);
    assert.equal(isSubmitBlockedByBands([inBand], false), false);
  });
});

describe("band CRUD helpers", () => {
  it("upserts and removes by id", () => {
    const first = band({ id: "a" });
    assert.equal(upsertBand([], first).length, 1);
    const updated = upsertBand([first], { ...first, max: "9999999" });
    assert.equal(updated.length, 1);
    assert.equal(updated[0].max, "9999999");
    assert.equal(removeBand(updated, "a").length, 0);
    assert.notEqual(createBandId(1), createBandId(1));
  });
});
