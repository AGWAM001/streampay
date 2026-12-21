// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeeSnapshot } from "@/lib/fee-stats";
import type { StreamView } from "@/lib/stellar";

const mocks = vi.hoisted(() => ({
  walletAddress: null as string | null,
  readAvailable: vi.fn(),
  fetchAssetMeta: vi.fn(),
  getCachedAssetMeta: vi.fn(),
  observerConfig: null as null | {
    rpcUrl: string;
    onSnapshot?: (snapshot: FeeSnapshot) => void;
    onError?: (error: unknown) => void;
  },
}));

vi.mock("@/lib/stellar", () => ({
  isNativeXlm: (token: string) => token === "native",
  readAvailable: mocks.readAvailable,
  fetchAssetMeta: mocks.fetchAssetMeta,
  getCachedAssetMeta: mocks.getCachedAssetMeta,
  RPC_URL: "https://rpc.test",
  NETWORK_LABEL: "testnet",
}));

vi.mock("@/lib/wallet-context", () => ({
  useWallet: () => ({ address: mocks.walletAddress }),
}));

vi.mock("@/lib/fee-observer", () => ({
  FeeObserver: class {
    constructor(config: NonNullable<typeof mocks.observerConfig>) {
      mocks.observerConfig = config;
    }
    start() {}
    stop() {}
  },
}));

import { LocaleProvider } from "@/lib/i18n/provider";
import DustSweepPanel from "./DustSweepPanel";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {} }),
}));

const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function makeStream(overrides: Partial<StreamView> = {}): StreamView {
  return {
    id: "1",
    sender: "GSENDER",
    recipient: ADDRESS,
    token: "native",
    deposit: "5000000",
    withdrawn: "0",
    startTime: 1,
    endTime: 1_000,
    cancelable: false,
    status: "Active",
    ...overrides,
  };
}

function feeSnapshot(p50: number): FeeSnapshot {
  const dist = {
    min: p50,
    mode: p50,
    max: p50,
    p10: p50,
    p20: p50,
    p30: p50,
    p40: p50,
    p50,
    p60: p50,
    p70: p50,
    p80: p50,
    p90: p50,
    p95: p50,
    p99: p50,
  };
  return {
    ledger: 100,
    observedAt: Date.now(),
    soroban: dist,
    classic: dist,
  };
}

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

async function renderPanel(
  props: Partial<Parameters<typeof DustSweepPanel>[0]> = {}
) {
  await act(async () => {
    root.render(
      <LocaleProvider locale="en">
        <DustSweepPanel streams={[]} address={ADDRESS} {...props} />
      </LocaleProvider>
    );
  });
  await flush();
}

beforeEach(() => {
  (
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.walletAddress = null;
  mocks.readAvailable.mockReset();
  mocks.fetchAssetMeta.mockReset();
  mocks.getCachedAssetMeta.mockReset();
  mocks.observerConfig = null;
  mocks.readAvailable.mockResolvedValue(0n);
  mocks.fetchAssetMeta.mockRejectedValue(new Error("metadata unavailable"));
  mocks.getCachedAssetMeta.mockReturnValue(null);
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.clearAllMocks();
});

describe("DustSweepPanel", () => {
  it("renders no stale data when the wallet is disconnected", async () => {
    mocks.walletAddress = null;
    await renderPanel({
      address: null,
      streams: [makeStream({ id: "1" })],
    });

    expect(container.textContent).toBe("");
    expect(mocks.readAvailable).not.toHaveBeenCalled();
  });

  it("renders a clear empty state when there is no dust", async () => {
    await renderPanel({ streams: [makeStream({ id: "7" })] });

    expect(mocks.readAvailable).toHaveBeenCalledWith("7");
    expect(container.textContent).toContain("No dust balances found.");
  });

  it("groups by asset and claims the real stream and amount", async () => {
    mocks.walletAddress = ADDRESS;
    mocks.fetchAssetMeta.mockResolvedValue({ code: "XLM", decimals: 7 });
    mocks.readAvailable.mockImplementation(async (id: string) =>
      id === "101" ? 2_000_000n : 500_000n
    );
    const onClaim = vi.fn();

    await renderPanel({
      address: null,
      streams: [
        makeStream({ id: "101" }),
        makeStream({ id: "102" }),
      ],
      onClaim,
    });

    expect(container.textContent).toContain("0.2 XLM");
    expect(container.textContent).toContain("0.05 XLM");
    expect(container.textContent).toContain("0.25 XLM");
    expect(container.textContent).toContain("stream #101");
    expect(container.textContent).toContain("stream #102");

    const claimButtons = container.querySelectorAll(
      'button[aria-label^="Claim "]'
    );
    expect(claimButtons).toHaveLength(1);
    await act(async () => {
      (claimButtons[0] as HTMLButtonElement).click();
    });

    expect(onClaim).toHaveBeenCalledTimes(1);
    expect(onClaim).toHaveBeenCalledWith("101", 2_000_000n);
  });

  it("hides dismissed suggestions and persists the dismissal for the wallet", async () => {
    mocks.readAvailable.mockResolvedValue(1_500_000n);
    mocks.getCachedAssetMeta.mockReturnValue({ code: "XLM", decimals: 7 });
    const streams = [makeStream({ id: "5" })];

    await renderPanel({ streams });
    expect(container.textContent).toContain("0.15 XLM");

    const dismiss = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Dismiss"
    );
    expect(dismiss).not.toBeUndefined();
    await act(async () => {
      dismiss!.click();
    });
    await flush();

    expect(container.textContent).toContain("No dust balances found.");
    const raw = window.localStorage.getItem(
      `streampay:testnet:${ADDRESS}:dustDismissals`
    );
    expect(raw).toContain("native");

    // Remounting the panel keeps the suggestion hidden.
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPanel({ streams });
    expect(container.textContent).toContain("No dust balances found.");
  });

  it("uses the live fee check to block a claim that costs more than it delivers", async () => {
    mocks.readAvailable.mockResolvedValue(1_000_000n);
    mocks.getCachedAssetMeta.mockReturnValue({ code: "XLM", decimals: 7 });

    const onClaim = vi.fn();
    await renderPanel({ streams: [makeStream({ id: "8" })], onClaim });
    expect(
      container.querySelectorAll('button[aria-label^="Claim "]')
    ).toHaveLength(1);

    expect(mocks.observerConfig?.onSnapshot).toBeDefined();
    await act(async () => {
      mocks.observerConfig!.onSnapshot!(feeSnapshot(1_000_000));
    });
    await flush();

    expect(container.textContent).toContain(
      "Estimated fee: 1000000 stroops"
    );
    expect(container.textContent).toContain(
      "estimated fee is at least as large"
    );
    expect(
      container.querySelectorAll('button[aria-label^="Claim "]')
    ).toHaveLength(0);
  });

  it("enforces threshold bounds and paginates large asset lists", async () => {
    mocks.getCachedAssetMeta.mockImplementation((token: string) => ({
      code: token,
      decimals: 7,
    }));
    mocks.readAvailable.mockResolvedValue(2_000_000n);
    const streams = Array.from({ length: 21 }, (_, i) =>
      makeStream({ id: String(i + 1), token: `TOKEN${i + 1}` })
    );

    await renderPanel({ streams });
    const input = container.querySelector<HTMLInputElement>("#dust-threshold");
    expect(input).not.toBeNull();
    expect(input!.min).toBe("1000000");
    expect(input!.max).toBe("10000000");
    expect(container.textContent).toContain("Page 1 of 2");

    const inputProps = () => {
      const key = Object.keys(input!).find((name) =>
        name.startsWith("__reactProps$")
      );
      return key
        ? (input as unknown as Record<string, { onChange?: (e: unknown) => void; onBlur?: () => void }>)[
            key
          ]
        : null;
    };
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )!.set!;
    await act(async () => {
      setValue.call(input, "1");
      inputProps()?.onChange?.({ target: input, currentTarget: input });
    });
    expect(input!.value).toBe("1");
    await act(async () => {
      inputProps()?.onBlur?.();
    });
    expect(input!.value).toBe("1000000");

    const next = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Next page"
    ) as HTMLButtonElement;
    expect(next.disabled).toBe(false);
    await act(async () => next.click());
    expect(container.textContent).toContain("Page 2 of 2");
  });
});
