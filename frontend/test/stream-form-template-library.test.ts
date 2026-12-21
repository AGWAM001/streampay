import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Keypair } from "@stellar/stellar-sdk";

register(pathToFileURL(path.resolve(import.meta.dirname, "loader.mjs")).href);

const dom = new JSDOM("<!DOCTYPE html><html><body><div id='root'></div></body></html>", {
  url: "http://localhost:3000/",
  pretendToBeVisual: true,
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
global.window = dom.window as unknown as Window & typeof globalThis;
global.document = dom.window.document;
global.HTMLElement = dom.window.HTMLElement;
global.HTMLInputElement = dom.window.HTMLInputElement;
global.HTMLSelectElement = dom.window.HTMLSelectElement;
global.HTMLButtonElement = dom.window.HTMLButtonElement;
global.HTMLFormElement = dom.window.HTMLFormElement;
global.Event = dom.window.Event;
global.MouseEvent = dom.window.MouseEvent;

const streamFormMod = await import("../components/StreamForm.tsx");
const StreamForm = streamFormMod.default;
const { LocaleProvider } = await import("../lib/i18n/provider.tsx");
const { loadPersonalTemplateLibrary, clearAllTemplateLibrary } = await import(
  "../lib/templates/personal-library.ts"
);
const { WalletProvider } = await import("../lib/wallet-context.tsx");

const SENDER = Keypair.random().publicKey();
const RECIPIENT = Keypair.random().publicKey();
// Valid Stellar contract address (C...)
const USDC_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

function fireChange(element: HTMLElement, value: string) {
  (element as HTMLInputElement).value = value;
  const propKey = Object.keys(element).find((k) => k.startsWith("__reactProps$"));
  const props = propKey
    ? (element as unknown as Record<string, { onChange?: (e: unknown) => void }>)[propKey]
    : null;
  if (props?.onChange) {
    props.onChange({
      target: element,
      currentTarget: element,
      preventDefault: () => {},
      stopPropagation: () => {},
    });
  } else {
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

function fireClick(element: HTMLElement) {
  const propKey = Object.keys(element).find((k) => k.startsWith("__reactProps$"));
  const props = propKey
    ? (element as unknown as Record<string, { onClick?: (e: unknown) => void }>)[propKey]
    : null;
  if (props?.onClick) {
    props.onClick({
      preventDefault: () => {},
      stopPropagation: () => {},
      target: element,
      currentTarget: element,
    });
  } else {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  }
}

function fireSubmit(element: HTMLFormElement) {
  const propKey = Object.keys(element).find((k) => k.startsWith("__reactProps$"));
  const props = propKey
    ? (element as unknown as Record<string, { onSubmit?: (e: unknown) => void }>)[propKey]
    : null;
  if (props?.onSubmit) {
    props.onSubmit({
      preventDefault: () => {},
      stopPropagation: () => {},
      target: element,
      currentTarget: element,
    });
  } else {
    element.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  }
}

describe("StreamForm + PersonalTemplateLibrary End-to-End", () => {
  let root: Root | null = null;
  let container: HTMLElement;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    document.body.innerHTML = "<div id='root'></div>";
    container = document.getElementById("root")!;
    // Seed sessionStorage asset metadata for 6-decimal USDC
    window.sessionStorage.setItem(
      `streampay_asset_meta_testnet_${USDC_CONTRACT}`,
      JSON.stringify({ code: "USDC", decimals: 6 })
    );
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    clearAllTemplateLibrary(SENDER, "TESTNET");
  });

  it("populates empty library via Load Template, preserves 6-decimal USDC deposit & fractional days on submit", async () => {
    let createdArgs: { token: string; recipient: string; deposit: string; days: string } | null = null;

    root = createRoot(container);
    await act(async () => {
      root!.render(
        React.createElement(
          LocaleProvider,
          { locale: "en" },
          React.createElement(
            WalletProvider,
            null,
            React.createElement(StreamForm, {
              sender: SENDER,
              showTemplateLibrary: true,
              checkLatestVersion: async (id) => (id === 5 ? 2 : 1),
              fetchApprovedTemplate: async (id, ver) =>
                id === 5 && ver === 2
                  ? {
                      id: 5,
                      version: 2,
                      token: USDC_CONTRACT,
                      durationSeconds: "43200", // 0.5 days
                      cancelable: true,
                      useOracle: false,
                      minDeposit: "50000000", // 50 USDC at 6 decimals
                      maxDeposit: "500000000",
                    }
                  : null,
              onCreate: async (args) => {
                createdArgs = {
                  token: args.token,
                  recipient: args.recipient,
                  deposit: args.deposit,
                  days: args.days,
                };
              },
            })
          )
        )
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // Initially library is empty
    assert.equal(loadPersonalTemplateLibrary(SENDER, "TESTNET").length, 0);

    // User enters Template ID = 5 and clicks "Load Template"
    const idInput = container.querySelector('input[aria-label="Template ID"]') as HTMLInputElement;
    assert.ok(idInput);
    await act(async () => {
      fireChange(idInput, "5");
    });

    const loadBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Load Template")
    );
    assert.ok(loadBtn);
    await act(async () => {
      fireClick(loadBtn!);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // Library is now populated with Template #5 v2
    const lib = loadPersonalTemplateLibrary(SENDER, "TESTNET");
    assert.equal(lib.length, 1);
    assert.equal(lib[0].templateId, 5);
    assert.equal(lib[0].version, 2);
    assert.equal(lib[0].token, USDC_CONTRACT);

    // Preview displays 50 USDC (6 decimals, not hardcoded 7)
    assert.ok(container.textContent?.includes("50 USDC"));

    // Fill recipient and submit
    const recipientInput = container.querySelector('input[placeholder="G… / C…"]') as HTMLInputElement;
    assert.ok(recipientInput);
    await act(async () => {
      fireChange(recipientInput, RECIPIENT);
    });

    const form = container.querySelector("form") as HTMLFormElement;
    await act(async () => {
      fireSubmit(form);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    assert.deepEqual(createdArgs, {
      token: USDC_CONTRACT,
      recipient: RECIPIENT,
      deposit: "50000000", // Exact 6-decimal smallest units
      days: "0.5", // Exact fractional days (43200s / 86400s)
    });
  });
});
