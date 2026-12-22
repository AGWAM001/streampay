// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import ContractSafetyBanner from "./ContractSafetyBanner";
import type { ContractSafetyState } from "@/lib/contract-safety";

const NOW = 1_800_000_000;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(state: ContractSafetyState) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ContractSafetyBanner
        fetchState={async () => state}
        nowSeconds={() => NOW}
      />
    );
  });
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("ContractSafetyBanner (#1015)", () => {
  it("renders nothing when live with no pending upgrade", async () => {
    const el = await render({
      paused: false,
      pausedUntilSeconds: null,
      pendingUpgrade: null,
    });
    expect(el.querySelector('[data-testid="contract-safety-banner"]')).toBeNull();
  });

  it("shows paused state with auto-expiry from chain state", async () => {
    const el = await render({
      paused: true,
      pausedUntilSeconds: NOW + 3600,
      pendingUpgrade: null,
    });
    expect(el.textContent).toContain("Contract paused");
    expect(el.textContent).toContain("auto-expires");
  });

  it("shows pending upgrade hash and timelock ETA", async () => {
    const el = await render({
      paused: false,
      pausedUntilSeconds: null,
      pendingUpgrade: {
        wasmHashHex: "cd".repeat(32),
        unlockTimeSeconds: NOW + 172_800,
      },
    });
    expect(el.textContent).toContain("Contract upgrade pending");
    expect(el.textContent).toContain("cannot execute before");
  });
});
