import { describe, expect, it, vi } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";
import {
  buildScreeningPayload,
  createProxyScreeningProvider,
  parseScreeningResponse,
  resolveScreeningConfig,
  runScreening,
  screeningConfigFromEnv,
  screeningGateDecision,
  ScreeningInvalidAddressError,
  ScreeningMalformedResponseError,
  ScreeningProviderError,
  ScreeningTimeoutError,
  type ScreeningGateState,
  type ScreeningProvider,
} from "./screening-hook";

const ACCOUNT = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 8));
const enabled = resolveScreeningConfig({ proxyUrl: "https://proxy.example/screen" });

function mockProvider(
  impl: ScreeningProvider["screen"]
): ScreeningProvider & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    screen: (payload, signal) => {
      calls.push(payload);
      return impl(payload, signal);
    },
  };
}

describe("screening hook config", () => {
  it("is disabled with no proxy URL and defaults fail-closed when enabled", () => {
    expect(resolveScreeningConfig().enabled).toBe(false);
    expect(enabled.enabled).toBe(true);
    expect(enabled.failMode).toBe("fail-closed");
    expect(enabled.includeAmount).toBe(false);
  });

  it("reads explicit warn-only from env only", () => {
    expect(
      screeningConfigFromEnv({
        NEXT_PUBLIC_SCREENING_PROXY_URL: "https://proxy.example/screen",
        NEXT_PUBLIC_SCREENING_FAIL_MODE: "warn-only",
      }).failMode
    ).toBe("warn-only");
    expect(
      screeningConfigFromEnv({
        NEXT_PUBLIC_SCREENING_PROXY_URL: "https://proxy.example/screen",
        NEXT_PUBLIC_SCREENING_FAIL_MODE: "whatever",
      }).failMode
    ).toBe("fail-closed");
  });
});

describe("payload data minimization", () => {
  it("sends only address, type, and context — no amount or PII by default", () => {
    const payload = buildScreeningPayload(enabled, {
      address: ACCOUNT,
      context: "create",
      amount: "1000000000",
    });
    expect(payload).toEqual({
      address: ACCOUNT,
      addressType: "account",
      context: "create",
    });
    expect(Object.keys(payload)).not.toContain("amount");
    expect(JSON.stringify(payload)).not.toMatch(/name|email|amount|memo/i);
  });

  it("includes amount only on explicit operator opt-in", () => {
    const config = resolveScreeningConfig({
      proxyUrl: "https://proxy.example/screen",
      includeAmount: true,
    });
    expect(
      buildScreeningPayload(config, {
        address: CONTRACT,
        context: "claim",
        amount: "42",
      })
    ).toEqual({
      address: CONTRACT,
      addressType: "contract",
      context: "claim",
      amount: "42",
    });
  });

  it("classifies contract vs account and rejects invalid addresses", () => {
    expect(
      buildScreeningPayload(enabled, { address: CONTRACT, context: "create" })
        .addressType
    ).toBe("contract");
    expect(() =>
      buildScreeningPayload(enabled, { address: "not-an-address", context: "create" })
    ).toThrow(ScreeningInvalidAddressError);
    expect(() =>
      buildScreeningPayload(enabled, {
        address: `S${ACCOUNT.slice(1)}`,
        context: "create",
      })
    ).toThrow(ScreeningInvalidAddressError);
  });
});

describe("response parsing", () => {
  it("parses allow/review/block and queue spellings", () => {
    expect(parseScreeningResponse({ outcome: "allow" }).outcome).toBe("allow");
    expect(parseScreeningResponse({ outcome: "review" }).outcome).toBe("review");
    expect(parseScreeningResponse({ outcome: "block" }).outcome).toBe("block");
    expect(parseScreeningResponse({ status: "clear" }).outcome).toBe("allow");
    expect(parseScreeningResponse({ status: "flagged" }).outcome).toBe("review");
  });

  it("rejects malformed/partial responses instead of guessing", () => {
    for (const body of [null, "allow", {}, { outcome: "maybe" }, { outcome: 1 }]) {
      expect(() => parseScreeningResponse(body)).toThrow(
        ScreeningMalformedResponseError
      );
    }
    expect(() =>
      parseScreeningResponse({ outcome: "allow", reasonCodes: "X" })
    ).toThrow(ScreeningMalformedResponseError);
  });
});

describe("gate decision follows fail mode exactly", () => {
  const result = (
    outcome: "allow" | "review" | "block"
  ): Extract<ScreeningGateState, { kind: "result" }> => ({
    kind: "result",
    address: ACCOUNT,
    result: { outcome, reasonCodes: [], screenedAt: 0 },
  });
  const error: ScreeningGateState = {
    kind: "error",
    address: ACCOUNT,
    error: new Error("down"),
  };

  it("allow proceeds, review warns, block never proceeds", () => {
    for (const mode of ["fail-closed", "warn-only"] as const) {
      expect(screeningGateDecision(result("allow"), mode)).toEqual({
        canProceed: true,
        warn: false,
      });
      expect(screeningGateDecision(result("review"), mode)).toEqual({
        canProceed: true,
        warn: true,
      });
      expect(screeningGateDecision(result("block"), mode).canProceed).toBe(false);
    }
  });

  it("error blocks fail-closed and warns warn-only; disabled/idle proceed", () => {
    expect(screeningGateDecision(error, "fail-closed").canProceed).toBe(false);
    expect(screeningGateDecision(error, "warn-only")).toEqual({
      canProceed: true,
      warn: true,
    });
    expect(screeningGateDecision({ kind: "disabled" }, "fail-closed").canProceed).toBe(
      true
    );
    expect(screeningGateDecision({ kind: "idle" }, "fail-closed").canProceed).toBe(true);
    expect(
      screeningGateDecision({ kind: "pending", address: ACCOUNT }, "warn-only")
        .canProceed
    ).toBe(false);
  });
});

describe("runScreening with mock provider", () => {
  it("drives allow/review/block outcomes", async () => {
    for (const outcome of ["allow", "review", "block"] as const) {
      const provider = mockProvider(async () => ({
        outcome,
        reasonCodes: [],
        screenedAt: 1,
      }));
      const result = await runScreening(enabled, provider, {
        address: ACCOUNT,
        context: "create",
      });
      expect(result.outcome).toBe(outcome);
      expect(provider.calls).toHaveLength(1);
    }
  });

  it("times out with a typed error", async () => {
    const config = resolveScreeningConfig({
      proxyUrl: "https://proxy.example/screen",
      timeoutMs: 10,
    });
    const provider = mockProvider(
      (_payload, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        })
    );
    await expect(
      runScreening(config, provider, { address: ACCOUNT, context: "claim" })
    ).rejects.toBeInstanceOf(ScreeningTimeoutError);
  });
});

describe("proxy adapter", () => {
  it("posts the minimized payload and parses the response", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ outcome: "review", reasonCodes: ["PEP"], providerReferenceId: "r1" })
    );
    const provider = createProxyScreeningProvider(
      "https://proxy.example/screen",
      fetchImpl as typeof fetch
    );
    const result = await provider.screen(
      { address: ACCOUNT, addressType: "account", context: "create" },
      new AbortController().signal
    );
    expect(result.outcome).toBe("review");
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      address: ACCOUNT,
      addressType: "account",
      context: "create",
    });
    expect(init.headers).not.toHaveProperty("authorization");
  });

  it("maps HTTP and non-JSON responses to typed errors", async () => {
    const httpError = createProxyScreeningProvider(
      "https://proxy.example/screen",
      (async () => new Response("no", { status: 503 })) as typeof fetch
    );
    await expect(
      httpError.screen(
        { address: ACCOUNT, addressType: "account", context: "create" },
        new AbortController().signal
      )
    ).rejects.toBeInstanceOf(ScreeningProviderError);

    const nonJson = createProxyScreeningProvider(
      "https://proxy.example/screen",
      (async () => new Response("<html>")) as typeof fetch
    );
    await expect(
      nonJson.screen(
        { address: ACCOUNT, addressType: "account", context: "create" },
        new AbortController().signal
      )
    ).rejects.toBeInstanceOf(ScreeningMalformedResponseError);
  });
});
