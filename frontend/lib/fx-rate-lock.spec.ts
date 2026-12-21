import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  abandonRateLock,
  anchorServerClock,
  applyQuote,
  applyRequote,
  canProceedToConversion,
  confirmRequote,
  conversionEstimate,
  createRateLockPlan,
  evaluateRateLock,
  rejectRequote,
  serverNowMs,
  tickRateLock,
  type RateLockQuote,
} from "./fx-rate-lock";

const T0 = 1_700_000_000_000;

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

function plan() {
  return createRateLockPlan({
    streamAsset: "USDC",
    claimAmountSmallestUnits: 1_000_000_000n,
  });
}

/** Trusted server anchor sampled at T0 with monotonic 0. */
const clock = anchorServerClock({ serverTimeMs: T0, monotonicMs: 0 });

describe("fx rate-lock state machine (#798)", () => {
  it("quoted -> expiring -> expired driven by anchor expiry", () => {
    let state = applyQuote(plan(), quote(), clock, 0);
    expect(state.phase).toBe("quoted");
    expect(canProceedToConversion(state, clock, 0)).toBe(true);

    state = tickRateLock(state, clock, 95_000); // 25s left, inside warn window
    expect(state.phase).toBe("expiring");
    expect(canProceedToConversion(state, clock, 95_000)).toBe(true);

    state = tickRateLock(state, clock, 120_000);
    expect(state.phase).toBe("expired");
    expect(canProceedToConversion(state, clock, 120_000)).toBe(false);
    expect(conversionEstimate(state, clock, 120_000)).toBeNull();
  });

  it("expired window cannot proceed without re-quote + confirmation", () => {
    let state = applyQuote(plan(), quote(), clock, 0);
    state = tickRateLock(state, clock, 130_000);
    expect(evaluateRateLock(state, clock, 130_000).reason).toBe("expired");

    state = applyRequote(
      state,
      quote({
        id: "q2",
        price: "0.00066",
        buyAmount: "151515.15",
        quotedAtMs: T0 + 130_000,
        expiresAtMs: T0 + 250_000,
      }),
      clock,
      130_000
    );
    expect(state.phase).toBe("requoted");
    // Estimate still on the old quote; conversion blocked until confirm.
    expect(state.activeQuote?.id).toBe("q1");
    expect(canProceedToConversion(state, clock, 130_000)).toBe(false);
    expect(evaluateRateLock(state, clock, 130_000).reason).toBe(
      "requote_unconfirmed"
    );

    state = confirmRequote(state, clock, 131_000);
    expect(state.phase).toBe("quoted");
    expect(state.activeQuote?.id).toBe("q2");
    expect(canProceedToConversion(state, clock, 131_000)).toBe(true);
  });

  it("re-quote diff is explicit: price bps, buy delta, shortened expiry", () => {
    let state = applyQuote(plan(), quote(), clock, 0);
    state = applyRequote(
      state,
      quote({
        id: "q2",
        price: "0.000663", // +2% vs 0.00065
        buyAmount: "150829.60",
        quotedAtMs: T0 + 60_000,
        expiresAtMs: T0 + 90_000, // 30s window vs original 120s
      }),
      clock,
      60_000
    );
    expect(state.pendingDiff?.oldPrice).toBe("0.00065");
    expect(state.pendingDiff?.newPrice).toBe("0.000663");
    expect(state.pendingDiff?.priceDeltaBps).toBe(200n);
    expect(state.pendingDiff?.buyAmountDelta).toBe("-3016.55");
    expect(state.pendingDiff?.expiryShortened).toBe(true);
  });

  it("anchor-shortened re-quote lands in expiring after confirmation", () => {
    let state = applyQuote(plan(), quote(), clock, 0);
    state = applyRequote(
      state,
      quote({
        id: "q2",
        quotedAtMs: T0 + 60_000,
        expiresAtMs: T0 + 80_000, // 20s window
      }),
      clock,
      60_000
    );
    state = confirmRequote(state, clock, 60_000);
    expect(state.phase).toBe("expiring");
  });

  it("rejecting a re-quote restores the old window phase", () => {
    let state = applyQuote(plan(), quote(), clock, 0);
    state = applyRequote(
      state,
      quote({ id: "q2", quotedAtMs: T0 + 10_000, expiresAtMs: T0 + 200_000 }),
      clock,
      10_000
    );
    state = rejectRequote(state, clock, 10_000);
    expect(state.phase).toBe("quoted");
    expect(state.pendingQuote).toBeNull();
    expect(canProceedToConversion(state, clock, 10_000)).toBe(true);
  });

  it("claim amount in stream asset is unaffected by quote state", () => {
    let state = applyQuote(plan(), quote(), clock, 0);
    state = tickRateLock(state, clock, 200_000);
    state = applyRequote(
      state,
      quote({ id: "q2", quotedAtMs: T0 + 200_000, expiresAtMs: T0 + 320_000 }),
      clock,
      200_000
    );
    state = confirmRequote(state, clock, 200_000);
    expect(state.claimAmountSmallestUnits).toBe(1_000_000_000n);
    expect(state.streamAsset).toBe("USDC");
  });

  it("abandon mid-window leaks no state into the next claim", () => {
    let state = applyQuote(plan(), quote(), clock, 0);
    state = applyRequote(
      state,
      quote({ id: "q2", quotedAtMs: T0 + 10_000, expiresAtMs: T0 + 200_000 }),
      clock,
      10_000
    );
    const fresh = abandonRateLock(state);
    expect(fresh.phase).toBe("idle");
    expect(fresh.activeQuote).toBeNull();
    expect(fresh.pendingQuote).toBeNull();
    expect(fresh.pendingDiff).toBeNull();
    expect(canProceedToConversion(fresh, clock, 10_000)).toBe(false);
  });

  it("countdown uses server-anchored monotonic time, not local wall clock", () => {
    // Local wall clock is 5 minutes fast; server sample says T0.
    const skewed = anchorServerClock({ serverTimeMs: T0, monotonicMs: 5000 });
    expect(serverNowMs(skewed, 5000)).toBe(T0);
    expect(serverNowMs(skewed, 65_000)).toBe(T0 + 60_000);
    const state = applyQuote(plan(), quote(), skewed, 5000);
    // 60s of monotonic time later the window is still quoted, even though
    // a naive local clock would call it long expired.
    expect(evaluateRateLock(state, skewed, 65_000).phase).toBe("quoted");
  });

  it("near-boundary skew: trusted clock expires one epsilon early", () => {
    const state = applyQuote(plan(), quote(), clock, 0);
    // 0.5s before anchor expiry: inside the 1s epsilon margin -> expired.
    expect(evaluateRateLock(state, clock, 119_500).phase).toBe("expired");
    expect(evaluateRateLock(state, clock, 118_500).canProceed).toBe(true);
  });

  it("untrusted clock gets the full bounded-skew margin", () => {
    const untrusted = anchorServerClock({
      serverTimeMs: T0,
      monotonicMs: 0,
      trusted: false,
    });
    const state = applyQuote(plan(), quote(), untrusted, 0);
    // MAX_SKEW_SECONDS = 10s margin: expired from T0+110s onward.
    expect(evaluateRateLock(state, untrusted, 109_000).canProceed).toBe(true);
    expect(evaluateRateLock(state, untrusted, 111_000).phase).toBe("expired");
  });

  it("refuses an already-expired anchor quote", () => {
    expect(() =>
      applyQuote(plan(), quote({ expiresAtMs: T0 - 1 }), clock, 0)
    ).toThrow(/already expired/);
  });

  describe("with fake timers ticking every second", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("transitions through expiring to expired on interval ticks", () => {
      let state = applyQuote(plan(), quote(), clock, 0);
      let monotonic = 0;
      const phases: string[] = [state.phase];
      const timer = setInterval(() => {
        monotonic += 10_000;
        state = tickRateLock(state, clock, monotonic);
        if (phases[phases.length - 1] !== state.phase) phases.push(state.phase);
      }, 1000);
      vi.advanceTimersByTime(13_000);
      clearInterval(timer);
      expect(phases).toEqual(["quoted", "expiring", "expired"]);
    });
  });
});
