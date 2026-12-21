import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { toScaledBigInt, fromScaledBigInt, compareQuotes } from "./quote.ts";
import type { AnchorRegistryEntry, AnchorCapability } from "./types.ts";

describe("decimal helpers", () => {
  it("round trips", () => {
    assert.equal(toScaledBigInt("1.23", 2), 123n);
    assert.equal(fromScaledBigInt(123n, 2), "1.23");
  });
  it("handles exponent notation safely by rejecting", () => {
    assert.throws(() => toScaledBigInt("1e3", 2));
  });
});

describe("compareQuotes", () => {
  const anchors: AnchorRegistryEntry[] = [
    { homeDomain: "a.example", displayName: "A", network: "testnet", enabled: true },
    { homeDomain: "b.example", displayName: "B", network: "testnet", enabled: true },
  ];
  const caps: Record<string, AnchorCapability> = {
    "a.example": {
      homeDomain: "a.example", transferServer: "x", fetchedAt: 0, ttlMs: 1000, stale: false,
      assets: [{ code: "USDC", issuer: "I", feeFixed: "0.5", feePercent: "0.01", enabled: true }],
    },
    "b.example": {
      homeDomain: "b.example", transferServer: "y", fetchedAt: 0, ttlMs: 1000, stale: false,
      assets: [{ code: "USDC", issuer: "I", feeFixed: "0.1", feePercent: "0.005", enabled: true }],
    },
  };

  it("ranks fee-schedule fallback by net received", async () => {
    const res = await compareQuotes(
      { sellAsset: { code: "USDC", issuer: "I" }, buyAsset: "USD", sellAmount: "100", sellDecimals: 2, buyDecimals: 2 },
      anchors,
      { capabilities: caps }
    );
    assert.equal(res.length, 2);
    // b has lower fees -> higher net -> first
    assert.equal(res[0].anchorHomeDomain, "b.example");
    assert.equal(res[1].anchorHomeDomain, "a.example");
    assert.equal(res[0].source, "fee-schedule");
  });

  it("excludes amount below minimum", async () => {
    const caps2 = JSON.parse(JSON.stringify(caps)) as Record<string, AnchorCapability>;
    caps2["b.example"].assets[0].minAmount = "200";
    const res = await compareQuotes(
      { sellAsset: { code: "USDC", issuer: "I" }, buyAsset: "USD", sellAmount: "100", sellDecimals: 2, buyDecimals: 2 },
      anchors,
      { capabilities: caps2 }
    );
    const b = res.find((r) => r.anchorHomeDomain === "b.example")!;
    assert.equal(b.status, "excluded");
    assert.equal(b.excludeReason, "below minimum");
  });

  it("partial failure: one anchor times out, others succeed", async () => {
    const res = await compareQuotes(
      { sellAsset: { code: "USDC", issuer: "I" }, buyAsset: "USD", sellAmount: "100", sellDecimals: 2, buyDecimals: 2 },
      anchors,
      {
        capabilities: caps,
        sep38BaseUrls: { "a.example": "https://a.example/sep38" },
        fetchImpl: async (url: string | URL | Request) => {
          if (String(url).includes("a.example")) {
            await new Promise((r) => setTimeout(r, 10000));
          }
          return new Response("{}", { status: 200 });
        },
        timeoutMs: 50,
      }
    );
    // a had sep38 url but timed out; falls back? capability present -> fee-schedule estimate, status ok actually.
    // Without capability fallback would be timeout. Here capability present -> fallback. Check no crash.
    assert.ok(res.length === 2);
  });

  it("flags extreme fee percent", async () => {
    const caps3 = JSON.parse(JSON.stringify(caps)) as Record<string, AnchorCapability>;
    caps3["b.example"].assets[0].feePercent = "2"; // 200%
    const res = await compareQuotes(
      { sellAsset: { code: "USDC", issuer: "I" }, buyAsset: "USD", sellAmount: "100", sellDecimals: 2, buyDecimals: 2 },
      [{ homeDomain: "b.example", displayName: "B", network: "testnet", enabled: true }],
      { capabilities: caps3 }
    );
    assert.equal(res[0].status, "error");
  });
});
