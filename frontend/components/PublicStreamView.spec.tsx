// @vitest-environment jsdom

import { act, type ComponentPropsWithoutRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {} }),
  usePathname: () => "/share/testnet-42",
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: ComponentPropsWithoutRef<"a">) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

import PublicStreamView from "./PublicStreamView";
import PublicStreamShareActions from "./PublicStreamShareActions";
import { ToastProvider } from "./toast";
import { LocaleProvider } from "@/lib/i18n/provider";
import type { StreamView } from "@/lib/stream-types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SENDER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const RECIPIENT = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBX7A";
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const ACTIVE_STREAM: StreamView = {
  id: "42",
  sender: SENDER,
  recipient: RECIPIENT,
  token: TOKEN,
  deposit: "1000000000", // 100 XLM
  withdrawn: "200000000", // 20 XLM
  startTime: 1_700_000_000,
  endTime: 1_700_086_400, // 1 day
  cancelable: true,
  status: "Active",
};

describe("PublicStreamView (#906)", () => {
  let container: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders an active stream strictly read-only with live accrual and no signing controls", async () => {
    await act(async () => {
      root?.render(
        <LocaleProvider locale="en">
          <PublicStreamView
            state={{
              kind: "ok",
              network: "testnet",
              stream: ACTIVE_STREAM,
              assetMeta: { code: "XLM", decimals: 7 },
              initialNowSeconds: 1_700_043_200, // 50%
            }}
          />
        </LocaleProvider>
      );
    });

    expect(container.querySelector('[data-public-state="ok"]')).not.toBeNull();
    expect(container.textContent).toContain("TESTNET");
    expect(container.textContent).toContain("Read-only");
    expect(container.textContent).toContain("Stream #42");
    expect(container.textContent).toContain("100 XLM");
    expect(container.textContent).toContain("50 XLM");
    expect(container.textContent).toContain("20 XLM");
    expect(container.textContent).toContain("50% streamed");
    expect(container.querySelector('a[href="/stream/42"]')?.textContent).toContain(
      "Open in StreamPay"
    );

    // Strictly read-only: no connect-wallet, claim, cancel, or top-up controls.
    const buttons = Array.from(container.querySelectorAll("button")).map((b) =>
      (b.textContent ?? "").toLowerCase()
    );
    expect(buttons.every((text) => text === "copy" || text === "copied")).toBe(true);
    expect(container.textContent).not.toMatch(/connect wallet|claim all|cancel stream|top up/i);
  });

  it("renders terminal status and final amounts for a Cancelled stream", async () => {
    await act(async () => {
      root?.render(
        <LocaleProvider locale="en">
          <PublicStreamView
            state={{
              kind: "ok",
              network: "public",
              stream: {
                ...ACTIVE_STREAM,
                id: "77",
                status: "Cancelled",
                withdrawn: "350000000",
              },
              assetMeta: { code: "XLM", decimals: 7 },
            }}
          />
        </LocaleProvider>
      );
    });

    expect(container.textContent).toContain("PUBLIC");
    expect(container.textContent).toContain("Cancelled");
    expect(container.textContent).toContain("terminal state (Cancelled)");
    expect(container.textContent).toContain("35 XLM");
  });

  it("renders a distinct not-found state naming the stream id and network", async () => {
    await act(async () => {
      root?.render(
        <LocaleProvider locale="en">
          <PublicStreamView
            state={{ kind: "not-found", streamId: "999", network: "testnet" }}
          />
        </LocaleProvider>
      );
    });

    expect(container.querySelector('[data-public-state="not-found"]')).not.toBeNull();
    expect(container.textContent).toContain("Stream #999 not found");
    expect(container.textContent).toContain("Testnet");
  });

  it("renders a distinct archived state for expired/archived streams", async () => {
    await act(async () => {
      root?.render(
        <LocaleProvider locale="en">
          <PublicStreamView
            state={{ kind: "archived", streamId: "12", network: "public" }}
          />
        </LocaleProvider>
      );
    });

    expect(container.querySelector('[data-public-state="archived"]')).not.toBeNull();
    expect(container.textContent).toContain("Stream #12 is archived or expired");
    expect(container.textContent).toContain("Public Network (mainnet)");
  });

  it("renders a distinct wrong-network state without loading a different stream", async () => {
    await act(async () => {
      root?.render(
        <LocaleProvider locale="en">
          <PublicStreamView
            state={{
              kind: "wrong-network",
              streamId: "42",
              linkNetwork: "testnet",
              appNetwork: "public",
            }}
          />
        </LocaleProvider>
      );
    });

    expect(container.querySelector('[data-public-state="wrong-network"]')).not.toBeNull();
    expect(container.textContent).toContain("Wrong network for Stream #42");
    expect(container.textContent).toContain("Testnet");
    expect(container.textContent).toContain("Public Network (mainnet)");
    expect(container.textContent).toContain("never see a different stream");
  });

  it("renders a distinct malformed state for invalid links", async () => {
    await act(async () => {
      root?.render(
        <LocaleProvider locale="en">
          <PublicStreamView state={{ kind: "malformed", rawRef: "bad-ref" }} />
        </LocaleProvider>
      );
    });

    expect(container.querySelector('[data-public-state="malformed"]')).not.toBeNull();
    expect(container.textContent).toContain("Invalid stream share link");
    expect(container.textContent).toContain("bad-ref");
  });

  it("renders copy + client-side QR actions in PublicStreamShareActions", async () => {
    await act(async () => {
      root?.render(
        <LocaleProvider locale="en">
          <ToastProvider>
            <PublicStreamShareActions
              streamId="42"
              network="testnet"
              contractId="CAAP5FRQLPBOHD3CH7XMD4JY4WAX5PP3HNRWZP6Y3LZJZ4RQAB4D"
            />
          </ToastProvider>
        </LocaleProvider>
      );
    });

    expect(container.textContent).toContain("Read-Only Public Share Link");
    expect(container.textContent).toContain("/share/testnet-42-CAAP5F");
    expect(container.querySelector('[role="img"] svg')).not.toBeNull();
    expect(
      container.querySelector(
        'button[aria-label="Copy read-only stream share link to clipboard"]'
      )
    ).not.toBeNull();
  });
});
