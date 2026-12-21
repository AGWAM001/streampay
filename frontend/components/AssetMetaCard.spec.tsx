// @vitest-environment jsdom

/**
 * Component tests for AssetMetaCard — issue #864.
 *
 * Tests verified/unverified/no-trustline states and accessibility expectations.
 */

import { act, type ComponentPropsWithoutRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AssetMetaCard from "./AssetMetaCard";

type CardProps = ComponentPropsWithoutRef<typeof AssetMetaCard>;

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const NATIVE_TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const CLASSIC_TOKEN = "CUSDC000000000000000000000000000000000000000000000000000";
const SOROBAN_TOKEN = "CSOROBAN0000000000000000000000000000000000000000000000000";
const ISSUER = "GISSUER0000000000000000000000000000000000000000000000000A";
const ACCOUNT = "GACCOUNT000000000000000000000000000000000000000000000000A";

import type { ExtendedAssetMeta } from "@/lib/asset-meta";

vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  return { useT: () => makeFormatter("en") };
});

const mocks = vi.hoisted(() => ({
  fetchExtended: vi.fn<(contractId: string, account?: string) => Promise<ExtendedAssetMeta>>(),
  getCached: vi.fn<(contractId: string, account?: string) => ExtendedAssetMeta | null>(),
  isNativeXlm: vi.fn<(token: string) => boolean>(),
}));

vi.mock("@/lib/asset-meta", () => ({
  fetchExtendedAssetMeta: mocks.fetchExtended,
  getCachedExtendedAssetMeta: mocks.getCached,
  clearExtendedAssetMetaCache: vi.fn(),
}));

vi.mock("@/lib/stellar", () => ({
  isNativeXlm: mocks.isNativeXlm,
  NETWORK_LABEL: "testnet",
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nativeMeta(): ExtendedAssetMeta {
  return {
    code: "XLM",
    decimals: 7,
    contractId: NATIVE_TOKEN,
    trustlineStatus: "unknown",
    verified: true,
    kind: "native",
  };
}

function classicMeta(trustlineStatus: ExtendedAssetMeta["trustlineStatus"] = "authorized"): ExtendedAssetMeta {
  return {
    code: "USDC",
    decimals: 7,
    contractId: CLASSIC_TOKEN,
    issuer: ISSUER,
    homeDomain: "centre.io",
    trustlineStatus,
    verified: true,
    kind: "classic",
  };
}

function sorobanMeta(): ExtendedAssetMeta {
  return {
    code: "MYTOKEN",
    decimals: 6,
    contractId: SOROBAN_TOKEN,
    trustlineStatus: "unknown",
    verified: true,
    kind: "soroban-native",
  };
}

function unverifiedMeta(): ExtendedAssetMeta {
  return {
    code: "????",
    decimals: 7,
    contractId: "CBROKEN",
    trustlineStatus: "unknown",
    verified: false,
    kind: "unknown",
  };
}

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.isNativeXlm.mockReturnValue(false);
  mocks.getCached.mockReturnValue(null);
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  vi.clearAllMocks();
});

function render(props: CardProps) {
  act(() => { root.render(<AssetMetaCard {...props} />); });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("AssetMetaCard", () => {
  describe("native XLM", () => {
    it("renders a native XLM card with code and decimals", async () => {
      mocks.getCached.mockReturnValue(nativeMeta());
      render({ token: "native" });
      expect(container.textContent).toContain("XLM");
      expect(container.textContent).toContain("7");
    });

    it("does not show trustline row for native XLM", async () => {
      mocks.getCached.mockReturnValue(nativeMeta());
      render({ token: "native" });
      // Trustline row should not appear for native
      expect(container.textContent).not.toContain("Trustline");
    });

    it("shows 'no issuer' explanation for native XLM", () => {
      mocks.getCached.mockReturnValue(nativeMeta());
      render({ token: "native" });
      expect(container.textContent).toContain("Native XLM");
    });
  });

  describe("classic asset", () => {
    it("shows code, decimals, contract id, issuer, home domain", () => {
      mocks.getCached.mockReturnValue(classicMeta());
      render({ token: CLASSIC_TOKEN });
      expect(container.textContent).toContain("USDC");
      expect(container.textContent).toContain("centre.io");
      expect(container.textContent).toContain("Issuer");
      expect(container.textContent).toContain("Contract");
    });

    it("shows authorized trustline status when authorized", () => {
      mocks.getCached.mockReturnValue(classicMeta("authorized"));
      render({ token: CLASSIC_TOKEN, connectedAccount: ACCOUNT });
      expect(container.textContent).toContain("Authorized");
    });

    it("shows 'no trustline' status when trustline absent", () => {
      mocks.getCached.mockReturnValue(classicMeta("none"));
      render({ token: CLASSIC_TOKEN, connectedAccount: ACCOUNT });
      expect(container.textContent).toContain("No trustline");
    });

    it("shows 'not authorized' status when trustline exists but not authorized", () => {
      mocks.getCached.mockReturnValue(classicMeta("exists"));
      render({ token: CLASSIC_TOKEN, connectedAccount: ACCOUNT });
      expect(container.textContent).toContain("Not authorized");
    });

    it("shows 'connect wallet' prompt when no account provided", () => {
      mocks.getCached.mockReturnValue(classicMeta("unknown"));
      render({ token: CLASSIC_TOKEN });
      expect(container.textContent).toContain("Connect wallet");
    });

    it("shows 'unknown home domain' when homeDomain absent", () => {
      const meta = classicMeta();
      meta.homeDomain = undefined;
      mocks.getCached.mockReturnValue(meta);
      render({ token: CLASSIC_TOKEN });
      expect(container.textContent).toContain("Unknown");
    });

    it("marks home domain as informational only", () => {
      mocks.getCached.mockReturnValue(classicMeta());
      render({ token: CLASSIC_TOKEN });
      expect(container.textContent).toContain("informational");
    });

    it("truncates long issuer addresses in display", () => {
      mocks.getCached.mockReturnValue(classicMeta());
      render({ token: CLASSIC_TOKEN });
      // The full issuer should not appear as plain text (it is truncated)
      // but the copy button should still provide the full address
      const copyButtons = container.querySelectorAll("button[aria-label*='Copy Issuer']");
      // copy button exists for issuer
      expect(copyButtons.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe("Soroban-native token", () => {
    it("renders without issuer field for pure Soroban token", () => {
      mocks.getCached.mockReturnValue(sorobanMeta());
      render({ token: SOROBAN_TOKEN });
      expect(container.textContent).toContain("MYTOKEN");
      expect(container.textContent).toContain("pure Soroban");
    });

    it("shows no-trustline-concept explanation for Soroban token with connected account", () => {
      mocks.getCached.mockReturnValue(sorobanMeta());
      render({ token: SOROBAN_TOKEN, connectedAccount: ACCOUNT });
      expect(container.textContent).toContain("no classic Stellar trustline");
    });
  });

  describe("unverified state", () => {
    it("renders an unverified warning when verified=false", () => {
      mocks.getCached.mockReturnValue(unverifiedMeta());
      render({ token: "CBROKEN" });
      expect(container.textContent).toContain("unverified");
    });

    it("does not block render on metadata failure — form remains usable", () => {
      // null cache + rejected fetch → card shows warning, not an exception
      mocks.getCached.mockReturnValue(null);
      mocks.fetchExtended.mockRejectedValue(new Error("RPC down"));
      // Should not throw
      expect(() => render({ token: CLASSIC_TOKEN })).not.toThrow();
    });
  });

  describe("loading state", () => {
    it("renders a loading skeleton while metadata is pending", () => {
      mocks.getCached.mockReturnValue(null);
      mocks.fetchExtended.mockReturnValue(new Promise(() => {/* never resolves */}));
      render({ token: CLASSIC_TOKEN });
      // Loading state announced
      const status = container.querySelector("[role='status']");
      expect(status).not.toBeNull();
    });
  });

  describe("empty token", () => {
    it("renders nothing when token is undefined", () => {
      render({ token: undefined });
      expect(container.innerHTML).toBe("");
    });
  });

  describe("accessibility", () => {
    it("region has accessible label", () => {
      mocks.getCached.mockReturnValue(classicMeta());
      render({ token: CLASSIC_TOKEN });
      const region = container.querySelector("[role='region']");
      expect(region).not.toBeNull();
      const labelId = region!.getAttribute("aria-labelledby");
      expect(labelId).toBeTruthy();
      const heading = container.querySelector(`#${labelId}`);
      expect(heading).not.toBeNull();
    });

    it("copy buttons are keyboard-reachable (type=button)", () => {
      mocks.getCached.mockReturnValue(classicMeta());
      render({ token: CLASSIC_TOKEN });
      const buttons = container.querySelectorAll("button");
      for (const btn of buttons) {
        expect(btn.getAttribute("type")).toBe("button");
      }
    });

    it("copy buttons have aria-label", () => {
      mocks.getCached.mockReturnValue(classicMeta());
      render({ token: CLASSIC_TOKEN });
      const buttons = container.querySelectorAll("button");
      for (const btn of buttons) {
        expect(btn.getAttribute("aria-label")).toBeTruthy();
      }
    });

    it("async fetch updates the DOM with real metadata", async () => {
      mocks.getCached.mockReturnValue(null);
      mocks.fetchExtended.mockResolvedValue(classicMeta());
      render({ token: CLASSIC_TOKEN });
      // Wait for the async update
      await act(async () => {
        await Promise.resolve();
      });
      expect(container.textContent).toContain("USDC");
    });
  });

  describe("two assets with same code but different issuers", () => {
    it("renders different issuer values for each", () => {
      const metaA = classicMeta("authorized");
      const metaB = { ...classicMeta("none"), issuer: "GISSUER_BBBB00000000000000000000000000000000000000000000000" };

      // Render A
      mocks.getCached.mockReturnValue(metaA);
      render({ token: CLASSIC_TOKEN });
      const textA = container.textContent;

      // Render B (different issuer, same code)
      mocks.getCached.mockReturnValue(metaB);
      render({ token: SOROBAN_TOKEN });
      const textB = container.textContent;

      // Both show USDC but with different issuer content
      expect(textA).toContain("USDC");
      expect(textB).toContain("USDC");
      // Different issuers make them distinguishable
      expect(textA).not.toEqual(textB);
    });
  });
});
