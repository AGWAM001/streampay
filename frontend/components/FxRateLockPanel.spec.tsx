// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FxRateLockPanel from "./FxRateLockPanel";
import {
  anchorServerClock,
  applyQuote,
  applyRequote,
  createRateLockPlan,
  type RateLockQuote,
  type RateLockState,
} from "@/lib/fx-rate-lock";

vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  return { useT: () => makeFormatter("en") };
});

const T0 = 1_700_000_000_000;
const clock = anchorServerClock({ serverTimeMs: T0, monotonicMs: 0 });

function quote(overrides: Partial<RateLockQuote> = {}): RateLockQuote {
  return {
    id: "q1",
    anchorName: "Example Anchor",
    firm: true,
    sellAsset: "stellar:USDC:GISSUER",
    buyAsset: "iso4217:NGN",
    price: "0.00065",
    sellAmount: "100",
    buyAmount: "153846.15",
    quotedAtMs: T0,
    expiresAtMs: T0 + 120_000,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;
let monotonic: number;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  monotonic = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function render(state: RateLockState, handlers = {}) {
  act(() => {
    root.render(
      <FxRateLockPanel
        state={state}
        clock={clock}
        monotonicNow={() => monotonic}
        onRequote={vi.fn()}
        onConfirmRequote={vi.fn()}
        onRejectRequote={vi.fn()}
        onAbandon={vi.fn()}
        {...handlers}
      />
    );
  });
}

function baseState(): RateLockState {
  return applyQuote(
    createRateLockPlan({
      streamAsset: "USDC",
      claimAmountSmallestUnits: 1_000_000_000n,
    }),
    quote(),
    clock,
    0
  );
}

describe("FxRateLockPanel (#798)", () => {
  it("shows countdown, fixed claim amount, and anchor-lock disclaimer", () => {
    render(baseState());
    expect(container.textContent).toContain("expires in 119s");
    expect(container.textContent).toContain("1000000000 smallest units of USDC");
    expect(container.textContent).toContain("streampay never guarantees a rate");
    expect(container.textContent).toContain("Example Anchor");
  });

  it("warns when expiring and blocks with expired message after expiry", () => {
    render(baseState());
    monotonic = 100_000; // 20s left
    act(() => vi.advanceTimersByTime(1000));
    expect(container.textContent).toContain("about to expire");

    monotonic = 121_000;
    act(() => vi.advanceTimersByTime(1000));
    expect(container.textContent).toContain("has expired");
    expect(container.textContent).toContain("Conversion is blocked");
    // Stale estimate no longer presented as current.
    expect(container.textContent).not.toContain("Conversion estimate");
  });

  it("shows explicit rate diff requiring confirmation on re-quote", () => {
    const onConfirm = vi.fn();
    let state = baseState();
    state = applyRequote(
      state,
      quote({
        id: "q2",
        price: "0.000663",
        buyAmount: "150829.60",
        quotedAtMs: T0 + 60_000,
        expiresAtMs: T0 + 90_000,
      }),
      clock,
      60_000
    );
    monotonic = 60_000;
    render(state, { onConfirmRequote: onConfirm });
    expect(container.textContent).toContain("Rate changed on re-quote");
    expect(container.textContent).toContain("0.00065 → 0.000663 (200 bps)");
    expect(container.textContent).toContain("shortened the new window");
    const button = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Confirm new rate")
    );
    act(() => button?.click());
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
