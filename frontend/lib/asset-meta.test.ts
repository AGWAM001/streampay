/**
 * Unit tests for pure helper functions in asset-meta-helpers.ts — issue #864.
 *
 * Uses the Node test runner (node:test) to match the existing test style in
 * this codebase. Tests call the real exported functions rather than
 * reimplementing their logic.
 *
 * Integration tests that need Vitest module mocking live in
 * asset-meta.spec.ts (components/) alongside the component tests.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { deriveKind, mapTrustlineStatus } from "./asset-meta-helpers.ts";

// ---------------------------------------------------------------------------
// deriveKind
// ---------------------------------------------------------------------------

describe("deriveKind", () => {
  it("native XLM → 'native'", () => {
    assert.equal(deriveKind(null, true), "native");
  });

  it("token with issuer, non-native → 'classic'", () => {
    assert.equal(deriveKind("GDUMMY_ISSUER", false), "classic");
  });

  it("token without issuer, non-native → 'soroban-native'", () => {
    assert.equal(deriveKind(null, false), "soroban-native");
  });

  it("native flag takes precedence over non-null issuer", () => {
    // Should not occur in practice, but native wins when flagged.
    assert.equal(deriveKind("GISSUER", true), "native");
  });
});

// ---------------------------------------------------------------------------
// mapTrustlineStatus
// ---------------------------------------------------------------------------

describe("mapTrustlineStatus", () => {
  const issuer = "GISSUER_AAAA";
  const code = "USDC";

  it("returns 'authorized' when trustline exists and is authorized", () => {
    const balances = [
      { asset_code: code, asset_issuer: issuer, is_authorized: true },
    ];
    assert.equal(mapTrustlineStatus(balances, code, issuer), "authorized");
  });

  it("returns 'exists' when trustline exists but not authorized", () => {
    const balances = [
      { asset_code: code, asset_issuer: issuer, is_authorized: false },
    ];
    assert.equal(mapTrustlineStatus(balances, code, issuer), "exists");
  });

  it("returns 'none' when no matching trustline is present", () => {
    const balances = [{ asset_code: "XLM", asset_issuer: issuer }];
    assert.equal(mapTrustlineStatus(balances, code, issuer), "none");
  });

  it("returns 'none' when balances is empty", () => {
    assert.equal(mapTrustlineStatus([], code, issuer), "none");
  });

  it("returns 'unknown' when balances is undefined", () => {
    assert.equal(mapTrustlineStatus(undefined, code, issuer), "unknown");
  });

  it("distinguishes two assets with the same code but different issuers", () => {
    const issuerA = "GISSUER_AAAA";
    const issuerB = "GISSUER_BBBB";
    const balances = [
      { asset_code: code, asset_issuer: issuerA, is_authorized: true },
      { asset_code: code, asset_issuer: issuerB, is_authorized: false },
    ];
    assert.equal(mapTrustlineStatus(balances, code, issuerA), "authorized");
    assert.equal(mapTrustlineStatus(balances, code, issuerB), "exists");
  });
});
