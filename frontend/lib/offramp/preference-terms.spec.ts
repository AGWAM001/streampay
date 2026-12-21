import { describe, expect, it } from "vitest";
import {
  FEE_INCREASE_ABSOLUTE_THRESHOLD,
  acknowledgeTerms,
  checkPreference,
  diffTerms,
  effectiveFee,
  feeShape,
  type AnchorTerms,
  type CashOutPreference,
} from "./preference-terms";
import { normalizePreference } from "./preference-store";
import { parseInfoResponse } from "./anchor-terms";

const base: AnchorTerms = { feeFixed: 1, feePercent: 0.5, minAmount: 10, maxAmount: 1000 };
const TYPICAL = 100; // base effective fee = 1 + 0.5 = 1.5

const pref = (over: Partial<CashOutPreference> = {}): CashOutPreference => ({
  id: "p1",
  anchorId: "anchor",
  asset: "USDC",
  transferServer: "https://a.example",
  typicalAmount: TYPICAL,
  createdAt: 1,
  snapshot: { ...base, anchorId: "anchor", asset: "USDC", takenAt: 1 },
  ...over,
});

describe("diffTerms", () => {
  it("shows nothing when terms are unchanged", () => {
    expect(diffTerms(base, base, TYPICAL).alerts).toEqual([]);
  });

  it("alerts on a fee increase beyond both thresholds", () => {
    const d = diffTerms(base, { ...base, feeFixed: 2 }, TYPICAL);
    expect(d.alerts).toEqual([{ kind: "fee-increase", oldFee: 1.5, newFee: 2.5 }]);
  });

  it("ignores trivial fee increases", () => {
    // +0.005 is under the absolute threshold even though... relative is 0.3 %.
    expect(diffTerms(base, { ...base, feeFixed: 1.005 }, TYPICAL).alerts).toEqual([]);
    expect(FEE_INCREASE_ABSOLUTE_THRESHOLD).toBe(0.01);
    // +0.05 clears the absolute floor but is only 3.3 % of 1.5.
    expect(diffTerms(base, { ...base, feeFixed: 1.05 }, TYPICAL).alerts).toEqual([]);
  });

  it("does not alert on a fee decrease", () => {
    expect(diffTerms(base, { ...base, feeFixed: 0, feePercent: 0.1 }, TYPICAL).alerts).toEqual([]);
  });

  it("alerts when max drops below the typical amount", () => {
    const d = diffTerms(base, { ...base, maxAmount: 50 }, TYPICAL);
    expect(d.alerts).toEqual([{ kind: "max-below-typical", oldMax: 1000, newMax: 50 }]);
  });

  it("does not alert when max drops but stays above the typical amount", () => {
    expect(diffTerms(base, { ...base, maxAmount: 500 }, TYPICAL).alerts).toEqual([]);
  });

  it("alerts when min rises above the typical amount", () => {
    const d = diffTerms(base, { ...base, minAmount: 250 }, TYPICAL);
    expect(d.alerts).toEqual([{ kind: "min-above-typical", oldMin: 10, newMin: 250 }]);
  });

  it("compares effective fee when the representation changes", () => {
    // 1 fixed + 0.5 % @100 = 1.5  ->  2 % @100 = 2.0 (+33 %)
    const d = diffTerms(base, { ...base, feeFixed: 0, feePercent: 2 }, TYPICAL);
    expect(d.representationChanged).toBe(true);
    expect(d.alerts).toEqual([{ kind: "fee-increase", oldFee: 1.5, newFee: 2 }]);
    // Same effective fee under a different shape: explained, not alerted.
    const same = diffTerms({ ...base, feePercent: 0 }, { ...base, feeFixed: 0, feePercent: 1 }, TYPICAL);
    expect(same.representationChanged).toBe(true);
    expect(same.alerts).toEqual([]);
  });

  it("classifies fee shapes", () => {
    expect(feeShape({ feeFixed: 0, feePercent: 0 })).toBe("none");
    expect(feeShape({ feeFixed: 1, feePercent: 0 })).toBe("fixed");
    expect(feeShape({ feeFixed: 0, feePercent: 1 })).toBe("percent");
    expect(feeShape(base)).toBe("mixed");
    expect(effectiveFee(base, 200)).toBe(2);
  });
});

describe("checkPreference", () => {
  it("migrates a preference with no snapshot silently", () => {
    const r = checkPreference(pref({ snapshot: undefined }), { status: "ok", terms: base });
    expect(r).toEqual({ status: "migrate", snapshot: base });
  });

  it("reports unreachable anchors as unverified, not changed", () => {
    expect(checkPreference(pref(), { status: "unavailable" })).toEqual({ status: "unverified" });
  });

  it("reports a delisted asset distinctly from a fee alert", () => {
    expect(checkPreference(pref(), { status: "delisted" })).toEqual({ status: "delisted" });
  });

  it("stops re-alerting for the same terms once acknowledged", () => {
    const worse = { ...base, feeFixed: 3 };
    const first = checkPreference(pref(), { status: "ok", terms: worse });
    expect(first.status).toBe("changed");
    const acked = acknowledgeTerms(pref(), worse, 99);
    expect(acked.snapshot?.takenAt).toBe(99);
    expect(checkPreference(acked, { status: "ok", terms: worse })).toEqual({ status: "ok" });
  });

  it("keeps alerting when not acknowledged", () => {
    const worse = { ...base, feeFixed: 3 };
    expect(checkPreference(pref(), { status: "ok", terms: worse }).status).toBe("changed");
    expect(checkPreference(pref(), { status: "ok", terms: worse }).status).toBe("changed");
  });
});

describe("storage migration and anchor parsing", () => {
  it("normalizes legacy records without snapshot or typical amount", () => {
    const p = normalizePreference({ id: "x", anchorId: "a", asset: "USDC", transferServer: "https://a" });
    expect(p?.snapshot).toBeUndefined();
    expect(p?.typicalAmount).toBe(100);
    expect(normalizePreference({ nope: true })).toBeNull();
  });

  it("parses SEP-24 info and maps failures safely", () => {
    const body = { withdraw: { USDC: { enabled: true, fee_fixed: 1, fee_percent: 0.5, min_amount: 10 } } };
    expect(parseInfoResponse(body, "USDC")).toEqual({
      status: "ok",
      terms: { feeFixed: 1, feePercent: 0.5, minAmount: 10, maxAmount: null },
    });
    expect(parseInfoResponse(body, "EURC")).toEqual({ status: "delisted" });
    expect(parseInfoResponse({ withdraw: { USDC: { enabled: false } } }, "USDC")).toEqual({ status: "delisted" });
    expect(parseInfoResponse({}, "USDC")).toEqual({ status: "unavailable" });
  });
});
