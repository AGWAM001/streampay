// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {} }),
  usePathname: () => "/",
}));

import NetworkRecoveryPrompt from "./NetworkRecoveryPrompt";
import { LocaleProvider } from "@/lib/i18n/provider";
import {
  createNetworkRecoveryStore,
  PUBLIC_PASSPHRASE,
  TESTNET_PASSPHRASE,
  type PreSignGuardResult,
} from "@/lib/network";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("NetworkRecoveryPrompt (#905)", () => {
  let container: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (root) {
      await act(async () => root?.unmount());
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders Freighter switch steps naming both networks and recovers on re-check", async () => {
    const store = createNetworkRecoveryStore();
    const mismatch = {
      appLabel: "testnet" as const,
      walletLabel: "public" as const,
      walletPassphrase: PUBLIC_PASSPHRASE,
    };

    let currentResult: PreSignGuardResult = { outcome: "block", mismatch };
    const onProbe = vi.fn(async () => currentResult);

    const pending = store.beginRecovery({
      mismatch,
      walletId: "freighter",
      walletName: "Freighter",
    });

    await act(async () => {
      root?.render(
        <LocaleProvider locale="en">
          <NetworkRecoveryPrompt
            store={store}
            onProbe={onProbe}
            supportsPolling={false}
          />
        </LocaleProvider>
      );
    });

    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(container.textContent).toContain("Switch Freighter to Testnet");
    expect(container.textContent).toContain("Public Network (mainnet)");
    expect(container.textContent).toContain("Freighter extension");

    const recheckBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Re-check network")
    );
    expect(recheckBtn).toBeDefined();

    // First re-check still mismatched -> modal stays open.
    await act(async () => {
      recheckBtn?.click();
    });
    expect(onProbe).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();

    // Switch wallet to Testnet -> re-check unblocks and closes modal.
    currentResult = { outcome: "allow", check: { state: "match" } };
    await act(async () => {
      recheckBtn?.click();
    });

    expect(onProbe).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    const resolution = await pending;
    expect(resolution.outcome).toBe("recovered");
  });

  it("renders Albedo-specific instructions and Re-check & retry action", async () => {
    const store = createNetworkRecoveryStore();
    const mismatch = {
      appLabel: "public" as const,
      walletLabel: "testnet" as const,
      walletPassphrase: TESTNET_PASSPHRASE,
    };

    const onProbe = vi.fn(async (): Promise<PreSignGuardResult> => ({
      outcome: "allow",
      check: { state: "match" },
    }));

    const pending = store.beginRecovery({
      mismatch,
      walletId: "albedo",
      walletName: "Albedo",
    });

    await act(async () => {
      root?.render(
        <LocaleProvider locale="en">
          <NetworkRecoveryPrompt
            store={store}
            onProbe={onProbe}
            supportsPolling={false}
          />
        </LocaleProvider>
      );
    });

    expect(container.textContent).toContain("Switch Albedo to Public Network (mainnet)");
    expect(container.textContent).toContain("Albedo");
    // Dangerous direction (public app, testnet wallet): explicit safety reassurance.
    expect(container.textContent).toContain("Nothing was submitted and no real funds moved");

    const retryBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Re-check & retry")
    );
    expect(retryBtn).toBeDefined();

    await act(async () => {
      retryBtn?.click();
    });

    const resolution = await pending;
    expect(resolution.outcome).toBe("recovered");
  });

  it("displays the reported passphrase when the wallet is on an unknown network", async () => {
    const store = createNetworkRecoveryStore();
    const futurenet = "Test SDF Future Network ; October 2022";
    const mismatch = {
      appLabel: "testnet" as const,
      walletLabel: "unknown" as const,
      walletPassphrase: futurenet,
    };

    const pending = store.beginRecovery({
      mismatch,
      walletId: "freighter",
      walletName: "Freighter",
    });

    await act(async () => {
      root?.render(
        <LocaleProvider locale="en">
          <NetworkRecoveryPrompt
            store={store}
            onProbe={async () => ({ outcome: "block", mismatch })}
            supportsPolling={false}
          />
        </LocaleProvider>
      );
    });

    expect(container.textContent).toContain("Reported network passphrase");
    expect(container.textContent).toContain(futurenet);

    const cancelBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Cancel signing")
    );
    await act(async () => {
      cancelBtn?.click();
    });

    const resolution = await pending;
    expect(resolution.outcome).toBe("cancelled");
  });

  it("auto-clears the block via polling without a page reload once the wallet switches", async () => {
    vi.useFakeTimers();
    const store = createNetworkRecoveryStore();
    const mismatch = {
      appLabel: "testnet" as const,
      walletLabel: "public" as const,
      walletPassphrase: PUBLIC_PASSPHRASE,
    };

    let calls = 0;
    const onProbe = vi.fn(async (): Promise<PreSignGuardResult> => {
      calls += 1;
      return calls >= 2
        ? { outcome: "allow", check: { state: "match" } }
        : { outcome: "block", mismatch };
    });

    const pending = store.beginRecovery({
      mismatch,
      walletId: "freighter",
      walletName: "Freighter",
    });

    await act(async () => {
      root?.render(
        <LocaleProvider locale="en">
          <NetworkRecoveryPrompt
            store={store}
            onProbe={onProbe}
            supportsPolling={true}
            pollIntervalMs={500}
          />
        </LocaleProvider>
      );
    });

    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();

    const resolution = await pending;
    expect(resolution.outcome).toBe("recovered");
  });
});
