import { describe, it, beforeEach } from "node:test";
import { strict as assert } from "node:assert";
import { loadRegistry, validateRegistryEntry } from "./registry.ts";
import { validateUrlSync, isDisallowedIpv4 } from "./ssrf.ts";
import { discoverSep1 } from "./sep1.ts";
import { probeCapabilities, clearCapabilityCache, getCapabilities } from "./sep24.ts";

describe("registry", () => {
  it("loads from config array", () => {
    const entries = loadRegistry([
      { homeDomain: "a.example", displayName: "A", network: "testnet", enabled: true },
    ]);
    assert.equal(entries.length, 1);
  });
  it("throws on invalid entry", () => {
    assert.throws(() => loadRegistry([{ homeDomain: 5 }]));
  });
  it("validateRegistryEntry reports errors", () => {
    assert.ok(validateRegistryEntry({}).length > 0);
  });
});

describe("ssrf", () => {
  it("blocks loopback", () => {
    assert.equal(validateUrlSync("http://127.0.0.1/x").safe, false);
  });
  it("blocks metadata", () => {
    assert.equal(validateUrlSync("http://169.254.169.254/").safe, false);
  });
  it("allows public https", () => {
    assert.equal(validateUrlSync("https://example.com/x").safe, true);
  });
  it("isDisallowedIpv4 true for private", () => {
    assert.equal(isDisallowedIpv4("10.0.0.1"), true);
  });
});

describe("sep1 discovery", () => {
  it("parses valid toml", async () => {
    const toml = `
TRANSFER_SERVER_SEP0024 = "https://anchor.example/sep24"
WEB_AUTH_ENDPOINT = "https://anchor.example/auth"
SIGNING_KEY = "GABC"
CURRENCIES = ["USDC", "EURC"]
`;
    const fetchImpl = async () => new Response(toml, { status: 200 });
    const res = await discoverSep1(
      { homeDomain: "anchor.example", displayName: "A", network: "testnet", enabled: true },
      { fetchImpl: fetchImpl as typeof fetch }
    );
    assert.equal(res.state.status, "ok");
    assert.equal(res.info?.transferServerSep24, "https://anchor.example/sep24");
    assert.equal(res.info?.webAuthEndpoint, "https://anchor.example/auth");
    assert.equal(res.info?.signingKey, "GABC");
    assert.deepEqual(res.info?.currencies, ["USDC", "EURC"]);
  });
  it("reports missing sep24", async () => {
    const toml = `WEB_AUTH_ENDPOINT = "https://anchor.example/auth"`;
    const fetchImpl = async () => new Response(toml, { status: 200 });
    const res = await discoverSep1(
      { homeDomain: "anchor.example", displayName: "A", network: "testnet", enabled: true },
      { fetchImpl: fetchImpl as typeof fetch }
    );
    assert.equal(res.state.status, "missing_sep24");
  });
  it("rejects malformed toml", async () => {
    const fetchImpl = async () => new Response("not = = toml", { status: 200 });
    const res = await discoverSep1(
      { homeDomain: "anchor.example", displayName: "A", network: "testnet", enabled: true },
      { fetchImpl: fetchImpl as typeof fetch }
    );
    assert.equal(res.state.status, "malformed_toml");
  });
  it("rejects non-https endpoint", async () => {
    const toml = `TRANSFER_SERVER_SEP0024 = "http://anchor.example/sep24"`;
    const fetchImpl = async () => new Response(toml, { status: 200 });
    const res = await discoverSep1(
      { homeDomain: "anchor.example", displayName: "A", network: "testnet", enabled: true },
      { fetchImpl: fetchImpl as typeof fetch }
    );
    assert.equal(res.state.status, "invalid_url");
  });
  it("rejects private ip target", async () => {
    const fetchImpl = async () => new Response("", { status: 200 });
    const res = await discoverSep1(
      { homeDomain: "127.0.0.1", displayName: "A", network: "testnet", enabled: true },
      { fetchImpl: fetchImpl as typeof fetch }
    );
    // initial url ssrf check
    assert.equal(res.state.status, "ssrf_blocked");
  });
  it("rejects oversized response", async () => {
    const big = "a".repeat(100000);
    const fetchImpl = async () => new Response(big, { status: 200 });
    const res = await discoverSep1(
      { homeDomain: "anchor.example", displayName: "A", network: "testnet", enabled: true },
      { fetchImpl: fetchImpl as typeof fetch, maxBytes: 100 }
    );
    assert.equal(res.state.status, "oversized");
  });
  it("handles sep6 only (no sep24) as missing_sep24", async () => {
    const toml = `TRANSFER_SERVER = "https://anchor.example/sep6"`;
    const fetchImpl = async () => new Response(toml, { status: 200 });
    const res = await discoverSep1(
      { homeDomain: "anchor.example", displayName: "A", network: "testnet", enabled: true },
      { fetchImpl: fetchImpl as typeof fetch }
    );
    assert.equal(res.state.status, "missing_sep24");
  });
});

describe("sep24 capabilities", () => {
  beforeEach(() => clearCapabilityCache());
  it("normalises withdraw assets", async () => {
    const json = {
      withdraw: {
        "USDC:ISSUER1": { enabled: true, fee_fixed: "0.5", fee_percent: "0.01", min_amount: "1", max_amount: "1000" },
      },
    };
    const fetchImpl = async () => new Response(JSON.stringify(json), { status: 200 });
    const state = await probeCapabilities("https://anchor.example/sep24", { fetchImpl: fetchImpl as typeof fetch });
    assert.equal(state.status, "ok");
    if (state.status === "ok") {
      const a = state.capability.assets[0];
      assert.equal(a.code, "USDC");
      assert.equal(a.issuer, "ISSUER1");
      assert.equal(a.feeFixed, "0.5");
      assert.equal(a.feePercent, "0.01");
      assert.equal(a.minAmount, "1");
      assert.equal(a.maxAmount, "1000");
    }
  });
  it("handles code-only key", async () => {
    const json = { withdraw: { USDC: { enabled: true, fee_fixed: 0, fee_percent: 0 } } };
    const fetchImpl = async () => new Response(JSON.stringify(json), { status: 200 });
    const state = await probeCapabilities("https://anchor.example/sep24", { fetchImpl: fetchImpl as typeof fetch });
    assert.equal(state.status, "ok");
    if (state.status === "ok") {
      assert.equal(state.capability.assets[0].code, "USDC");
      assert.equal(state.capability.assets[0].issuer, "");
    }
  });
  it("returns unreachable on network error", async () => {
    const fetchImpl = async () => { throw new Error("boom"); };
    const state = await probeCapabilities("https://anchor.example/sep24", { fetchImpl: fetchImpl as typeof fetch });
    assert.equal(state.status, "unreachable");
  });
  it("stale cache labelled on failure", async () => {
    const json = { withdraw: { USDC: { enabled: true } } };
    const fetchImpl = async () => new Response(JSON.stringify(json), { status: 200 });
    await probeCapabilities("https://anchor.example/sep24", { fetchImpl: fetchImpl as typeof fetch, ttlMs: 1 });
    // expire
    await new Promise((r) => setTimeout(r, 5));
    const fetchImpl2 = async () => { throw new Error("down"); };
    const state = await probeCapabilities("https://anchor.example/sep24", { fetchImpl: fetchImpl2 as typeof fetch, ttlMs: 1 });
    assert.equal(state.status, "ok");
    if (state.status === "ok") assert.equal(state.capability.stale, true);
  });
  it("getCapabilities uses cache when fresh", async () => {
    clearCapabilityCache();
    const json = { withdraw: { USDC: { enabled: true } } };
    const fetchImpl = async () => new Response(JSON.stringify(json), { status: 200 });
    const entry = { homeDomain: "anchor.example", displayName: "A", network: "testnet", enabled: true };
    await getCapabilities(entry, "https://anchor.example/sep24", { fetchImpl: fetchImpl as typeof fetch, ttlMs: 100000 });
    let calls = 0;
    const fetchImpl2 = async () => { calls++; return new Response("{}", { status: 200 }); };
    const st = await getCapabilities(entry, "https://anchor.example/sep24", { fetchImpl: fetchImpl2 as typeof fetch, ttlMs: 100000 });
    assert.equal(st.status, "ok");
    assert.equal(calls, 0);
  });
  it("asset_not_supported? findCapabilityAsset", async () => {
    clearCapabilityCache();
    const json = { withdraw: { USDC: { enabled: true, issuer: "I1" } } };
    const fetchImpl = async () => new Response(JSON.stringify(json), { status: 200 });
    const st = await probeCapabilities("https://anchor.example/sep24", { fetchImpl: fetchImpl as typeof fetch });
    assert.equal(st.status, "ok");
    if (st.status === "ok") {
      const a = st.capability.assets.find((x) => x.code === "USDC");
      assert.ok(a);
    }
  });
});
