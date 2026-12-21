// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from "react";
import { createRoot } from "react-dom/client";
import { StrKey } from "@stellar/stellar-sdk";
import ScreeningGateNotice from "./ScreeningGateNotice";
import { useScreeningGate } from "@/lib/compliance/use-screening-gate";
import {
  resolveScreeningConfig,
  type ScreeningGateState,
  type ScreeningProvider,
} from "@/lib/compliance/screening-hook";

vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  return { useT: () => makeFormatter("en") };
});

const ACCOUNT_A = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 11));
const ACCOUNT_B = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 12));
const config = resolveScreeningConfig({
  proxyUrl: "https://proxy.example/screen",
  appealContact: "compliance@example.com",
});

async function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(node);
  });
  return { container, root };
}

describe("ScreeningGateNotice outcome states", () => {
  it("renders nothing when disabled or idle", async () => {
    const disabled = resolveScreeningConfig();
    const { container } = await render(
      <ScreeningGateNotice config={disabled} state={{ kind: "disabled" }} />
    );
    expect(container.textContent).toBe("");
    const idle = await render(
      <ScreeningGateNotice config={config} state={{ kind: "idle" }} />
    );
    expect(idle.container.textContent).toBe("");
  });

  it.each([
    ["allow", "allowed"],
    ["review", "needs operator review"],
    ["block", "operator's policy"],
  ] as const)("shows %s outcome with fail mode", async (outcome, text) => {
    const state: ScreeningGateState = {
      kind: "result",
      address: ACCOUNT_A,
      result: { outcome, reasonCodes: [], screenedAt: 0 },
    };
    const { container } = await render(
      <ScreeningGateNotice config={config} state={state} />
    );
    expect(container.textContent).toContain(text);
    expect(container.textContent).toContain("fail-closed");
    if (outcome === "block") {
      expect(container.textContent).toContain("compliance@example.com");
      expect(container.textContent).toContain("contract itself is unaffected");
    }
  });

  it("shows error copy per fail mode", async () => {
    const state: ScreeningGateState = {
      kind: "error",
      address: ACCOUNT_A,
      error: new Error("down"),
    };
    const closed = await render(
      <ScreeningGateNotice config={config} state={state} />
    );
    expect(closed.container.textContent).toContain("fail-closed");
    expect(closed.container.textContent).toContain("blocked");

    const warnOnly = resolveScreeningConfig({
      proxyUrl: "https://proxy.example/screen",
      failMode: "warn-only",
    });
    const warned = await render(
      <ScreeningGateNotice config={warnOnly} state={state} />
    );
    expect(warned.container.textContent).toContain("warn-only");
    expect(warned.container.textContent).toContain("you can continue");
  });
});

function GateHarness({
  address,
  provider,
}: {
  address: string;
  provider: ScreeningProvider;
}) {
  const gate = useScreeningGate({
    address,
    context: "create",
    config: { proxyUrl: "https://proxy.example/screen" },
    provider,
  });
  return (
    <div>
      <output data-testid="state">
        {gate.state.kind === "result"
          ? gate.state.result.outcome
          : gate.state.kind}
      </output>
      <output data-testid="proceed">{String(gate.decision.canProceed)}</output>
    </div>
  );
}

describe("useScreeningGate", () => {
  it("makes no call when disabled", async () => {
    const screen = vi.fn(async () => ({
      outcome: "allow" as const,
      reasonCodes: [],
      screenedAt: 0,
    }));
    function DisabledHarness() {
      const gate = useScreeningGate({
        address: ACCOUNT_A,
        context: "create",
        config: {},
        provider: { screen },
      });
      return <output>{gate.state.kind}</output>;
    }
    const { container } = await render(<DisabledHarness />);
    expect(container.textContent).toBe("disabled");
    expect(screen).not.toHaveBeenCalled();
  });

  it("discards a stale result when the address changes mid-flight", async () => {
    let resolveA: ((value: never) => void) | undefined;
    const provider: ScreeningProvider = {
      screen: (payload) => {
        if (payload.address === ACCOUNT_A) {
          return new Promise((resolve) => {
            resolveA = resolve as (value: never) => void;
          });
        }
        return Promise.resolve({
          outcome: "allow" as const,
          reasonCodes: [],
          screenedAt: 0,
        });
      },
    };
    const { container, root } = await render(
      <GateHarness address={ACCOUNT_A} provider={provider} />
    );
    await act(async () => {
      root.render(<GateHarness address={ACCOUNT_B} provider={provider} />);
    });
    expect(
      container.querySelector('[data-testid="state"]')?.textContent
    ).toBe("allow");
    // Stale block for A arrives late and must not replace B's allow.
    await act(async () => {
      resolveA?.({
        outcome: "block",
        reasonCodes: [],
        screenedAt: 0,
      } as never);
    });
    expect(
      container.querySelector('[data-testid="state"]')?.textContent
    ).toBe("allow");
    expect(
      container.querySelector('[data-testid="proceed"]')?.textContent
    ).toBe("true");
  });
});
