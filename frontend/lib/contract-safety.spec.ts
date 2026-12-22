import { describe, expect, it } from "vitest";
import {
  decodePendingUpgrade,
  hasSafetyBanner,
  safetyBannerLines,
  shortenWasmHash,
  type ContractSafetyState,
} from "./contract-safety";

const HASH = "ab".repeat(32);
const NOW = 1_800_000_000;

describe("contract safety banner state (#1015)", () => {
  it("shows no banner when live and no upgrade is pending", () => {
    const state: ContractSafetyState = {
      paused: false,
      pausedUntilSeconds: null,
      pendingUpgrade: null,
    };
    expect(hasSafetyBanner(state)).toBe(false);
    expect(safetyBannerLines(state, NOW)).toEqual([]);
  });

  it("paused banner states the auto-expiry guaranteeing earned funds", () => {
    const lines = safetyBannerLines(
      { paused: true, pausedUntilSeconds: NOW + 3600, pendingUpgrade: null },
      NOW
    );
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe("paused");
    expect(lines[0].detail).toContain("auto-expires");
    expect(lines[0].detail).toContain("already-earned funds");
  });

  it("pending upgrade banner shows hash and earliest execution", () => {
    const lines = safetyBannerLines(
      {
        paused: false,
        pausedUntilSeconds: null,
        pendingUpgrade: { wasmHashHex: HASH, unlockTimeSeconds: NOW + 172_800 },
      },
      NOW
    );
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe("pending-upgrade");
    expect(lines[0].detail).toContain(shortenWasmHash(HASH));
    expect(lines[0].detail).toContain("cannot execute before");
  });

  it("paused line comes before pending-upgrade line", () => {
    const lines = safetyBannerLines(
      {
        paused: true,
        pausedUntilSeconds: NOW + 60,
        pendingUpgrade: { wasmHashHex: HASH, unlockTimeSeconds: NOW + 60 },
      },
      NOW
    );
    expect(lines.map((l) => l.kind)).toEqual(["paused", "pending-upgrade"]);
  });

  it("decodes pending_upgrade native shapes and rejects junk", () => {
    const bytes = new Uint8Array(32).fill(0xab);
    expect(
      decodePendingUpgrade({ new_wasm_hash: bytes, unlock_time: BigInt(NOW) })
    ).toEqual({ wasmHashHex: HASH, unlockTimeSeconds: NOW });
    expect(decodePendingUpgrade(null)).toBeNull();
    expect(decodePendingUpgrade({ new_wasm_hash: 42, unlock_time: NOW })).toBeNull();
    expect(decodePendingUpgrade("nope")).toBeNull();
  });
});
