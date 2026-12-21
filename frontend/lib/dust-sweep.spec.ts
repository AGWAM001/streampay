import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildDustSuggestions,
  clampDustThreshold,
  classifyDust,
  DEFAULT_DUST_THRESHOLD,
  groupDustSuggestionsByAsset,
  isDust,
  MAX_DUST_SUGGESTIONS,
  MAX_DUST_THRESHOLD,
  MIN_DUST_THRESHOLD,
  totalDustValue,
} from "./dust-sweep";
import {
  clearDustDismissal,
  dismissDustSuggestion,
  isDustDismissed,
  snoozeDustSuggestion,
} from "./storage";
import { MIN_CLAIM_AMOUNT, MIN_STREAM_DEPOSIT } from "./withdrawal";

describe("dust threshold bounds", () => {
  it("uses the documented contract constants for default and bounds", () => {
    expect(DEFAULT_DUST_THRESHOLD).toBe(MIN_CLAIM_AMOUNT);
    expect(MIN_DUST_THRESHOLD).toBe(MIN_CLAIM_AMOUNT);
    expect(MAX_DUST_THRESHOLD).toBe(MIN_STREAM_DEPOSIT);
  });

  it("clamps thresholds into the documented bounds", () => {
    expect(clampDustThreshold(0n)).toBe(MIN_DUST_THRESHOLD);
    expect(clampDustThreshold(1n)).toBe(MIN_DUST_THRESHOLD);
    expect(clampDustThreshold(-5n)).toBe(MIN_DUST_THRESHOLD);
    expect(clampDustThreshold(4_000_000n)).toBe(4_000_000n);
    expect(clampDustThreshold(MAX_DUST_THRESHOLD + 1n)).toBe(
      MAX_DUST_THRESHOLD
    );
    expect(clampDustThreshold("not-a-number")).toBe(MIN_DUST_THRESHOLD);
  });
});

describe("buildDustSuggestions", () => {
  it("classifies exactly at the threshold deterministically", () => {
    const atThreshold = buildDustSuggestions(
      [{ streamId: "1", asset: "XLM", amount: MIN_CLAIM_AMOUNT }],
      MIN_CLAIM_AMOUNT
    )[0];
    const belowThreshold = buildDustSuggestions(
      [{ streamId: "2", asset: "XLM", amount: MIN_CLAIM_AMOUNT - 1n }],
      MIN_CLAIM_AMOUNT
    )[0];

    expect(atThreshold.action).toBe("claim-now");
    expect(belowThreshold.action).toBe("wait");
    expect(classifyDust(MIN_CLAIM_AMOUNT, MIN_CLAIM_AMOUNT)).toBe("claim-now");
    expect(classifyDust(MIN_CLAIM_AMOUNT - 1n, MIN_CLAIM_AMOUNT)).toBe("wait");
    expect(isDust(MIN_CLAIM_AMOUNT - 1n)).toBe(true);
    expect(isDust(MIN_CLAIM_AMOUNT)).toBe(false);
  });

  it("keeps the real stream id and exact available amount per suggestion", () => {
    const suggestions = buildDustSuggestions(
      [
        { streamId: "11", asset: "XLM", amount: "2000000" },
        { streamId: "12", asset: "XLM", amount: 500_000n },
      ],
      MIN_CLAIM_AMOUNT
    );

    expect(suggestions).toHaveLength(2);
    expect(suggestions[0]).toMatchObject({
      streamId: "11",
      asset: "XLM",
      amount: 2_000_000n,
      claimable: 2_000_000n,
      action: "claim-now",
    });
    expect(suggestions[1]).toMatchObject({
      streamId: "12",
      asset: "XLM",
      amount: 500_000n,
      action: "wait",
    });
  });

  it("groups by asset and ranks groups and streams by BigInt value", () => {
    const suggestions = buildDustSuggestions([
      { streamId: "1", asset: "AAA", amount: 600_000n },
      { streamId: "2", asset: "AAA", amount: 900_000n },
      { streamId: "3", asset: "BBB", amount: 2_000_000n },
      { streamId: "4", asset: "BBB", amount: 3_000_000n },
    ]);

    expect(totalDustValue(suggestions)).toBe(6_500_000n);
    const groups = groupDustSuggestionsByAsset(suggestions);
    expect(groups.map((g) => g.asset)).toEqual(["BBB", "AAA"]);
    expect(groups[0].total).toBe(5_000_000n);
    expect(groups[0].suggestions.map((s) => s.streamId)).toEqual(["4", "3"]);
    expect(groups[1].total).toBe(1_500_000n);
    expect(groups[1].suggestions.map((s) => s.streamId)).toEqual(["2", "1"]);
  });

  it("handles missing metadata safely and does not invent fee values", () => {
    const [suggestion] = buildDustSuggestions([
      { streamId: "9", asset: "CUNKNOWN", amount: 1_500_000n },
    ]);

    expect(suggestion.unverified).toBe(true);
    expect(suggestion.code).toBeUndefined();
    expect(suggestion.decimals).toBeUndefined();
    expect(suggestion.feeStroops).toBeNull();
    expect(suggestion.estimatedFee).toBeNull();
    expect(suggestion.action).toBe("claim-now");
  });

  it("uses an available fee estimate and ignores claims that cost more than they deliver", () => {
    const lowFee = buildDustSuggestions(
      [{ streamId: "1", asset: "XLM", amount: 1_200_000n }],
      MIN_CLAIM_AMOUNT,
      { feeStroops: 200 }
    )[0];
    const highFee = buildDustSuggestions(
      [{ streamId: "2", asset: "XLM", amount: 1_200_000n }],
      MIN_CLAIM_AMOUNT,
      { feeStroops: 1_200_000 }
    )[0];

    expect(lowFee.action).toBe("claim-now");
    expect(lowFee.estimatedFee).toBe(200);
    expect(highFee.action).toBe("ignore");
    expect(highFee.reason).toContain("estimated fee");
    expect(
      buildDustSuggestions(
        [{ streamId: "3", asset: "XLM", amount: 1_200_000n }],
        MIN_CLAIM_AMOUNT,
        { feeStroops: Number.NaN }
      )[0].feeStroops
    ).toBeNull();
  });

  it("caps large lists at the top MAX_DUST_SUGGESTIONS by value", () => {
    const entries = Array.from({ length: MAX_DUST_SUGGESTIONS + 15 }, (_, i) => ({
      streamId: String(i + 1),
      asset: `ASSET${i}`,
      amount: BigInt(i + 1) * 1_000_000n,
    }));
    const suggestions = buildDustSuggestions(entries);

    expect(suggestions).toHaveLength(MAX_DUST_SUGGESTIONS);
    expect(suggestions[0].amount).toBe(
      BigInt(MAX_DUST_SUGGESTIONS + 15) * 1_000_000n
    );
    expect(suggestions[suggestions.length - 1].amount).toBe(
      16_000_000n
    );
    // A caller cannot raise the cap above the shared maximum.
    expect(
      buildDustSuggestions(entries, undefined, { limit: 500 })
    ).toHaveLength(MAX_DUST_SUGGESTIONS);
  });
});

describe("dust dismissal storage", () => {
  const values = new Map<string, string>();

  beforeEach(() => {
    values.clear();
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("scopes dismissals and snoozes to the wallet and network", () => {
    const wallet = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
    dismissDustSuggestion(wallet, "XLM", 60_000);
    snoozeDustSuggestion(wallet, "USDC", 1_500_000);

    expect(isDustDismissed(wallet, "XLM")).toBe(true);
    expect(isDustDismissed(wallet, "USDC")).toBe(true);
    expect(isDustDismissed("GOTHER", "XLM")).toBe(false);
    expect(Array.from(values.keys())).toEqual([
      `streampay:testnet:${wallet}:dustDismissals`,
    ]);

    expect(isDustDismissed(wallet, "XLM", 1_060_000)).toBe(false);
    expect(isDustDismissed(wallet, "USDC", 1_499_999)).toBe(true);
    expect(isDustDismissed(wallet, "USDC", 1_500_000)).toBe(false);

    clearDustDismissal(wallet, "XLM");
    expect(isDustDismissed(wallet, "XLM")).toBe(false);
  });

  it("supports forever snoozing and survives corrupt stored data", () => {
    const wallet = "GWALLET";
    snoozeDustSuggestion(wallet, "XLM", Number.MAX_SAFE_INTEGER);
    expect(isDustDismissed(wallet, "XLM", Date.now() + 10_000_000)).toBe(true);

    values.set(
      `streampay:testnet:${wallet}:dustDismissals`,
      "not valid json"
    );
    expect(isDustDismissed(wallet, "XLM")).toBe(false);
  });
});
