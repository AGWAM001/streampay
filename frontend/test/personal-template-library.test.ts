import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";

register(pathToFileURL(path.resolve(import.meta.dirname, "loader.mjs")).href);

const dom = new JSDOM("<!DOCTYPE html><html><body><div id='root'></div></body></html>", {
  url: "http://localhost:3000/settings",
  pretendToBeVisual: true,
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
global.window = dom.window as unknown as Window & typeof globalThis;
global.document = dom.window.document;
global.HTMLElement = dom.window.HTMLElement;
global.HTMLButtonElement = dom.window.HTMLButtonElement;
global.Event = dom.window.Event;
global.MouseEvent = dom.window.MouseEvent;

const libMod = await import("../components/PersonalTemplateLibrary.tsx");
const PersonalTemplateLibrary = libMod.default;
const {
  toggleFavouriteTemplate,
  recordTemplateRecent,
  clearAllTemplateLibrary,
} = await import("../lib/templates/personal-library.ts");

const ADDR_1 = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const ADDR_2 = "GBZXN7PIRZGNMHGA72ST2EQTV6QGQUVIBGF72ST2EQTV6QGQUVIBGF72";
const TOKEN = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";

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

describe("PersonalTemplateLibrary Component", () => {
  let root: Root | null = null;
  let container: HTMLElement;

  beforeEach(() => {
    window.localStorage.clear();
    document.body.innerHTML = "<div id='root'></div>";
    container = document.getElementById("root")!;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    clearAllTemplateLibrary(ADDR_1, "TESTNET");
    clearAllTemplateLibrary(ADDR_2, "TESTNET");
  });

  async function renderLib(props: Parameters<typeof PersonalTemplateLibrary>[0]) {
    if (!root) root = createRoot(container);
    await act(async () => {
      root!.render(React.createElement(PersonalTemplateLibrary, props));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it("renders empty state without requiring a connected wallet", async () => {
    await renderLib({ address: null, network: "TESTNET" });
    assert.ok(container.textContent?.includes("Personal Template Library"));
    assert.ok(container.textContent?.includes("Connect your wallet to save favourite templates"));
  });

  it("renders favourites then recents, flags stale versions, and supports Use latest + clear actions", async () => {
    toggleFavouriteTemplate(ADDR_1, { templateId: 4, version: 1, token: TOKEN }, "TESTNET", 100);
    toggleFavouriteTemplate(ADDR_1, { templateId: 4, version: 2, token: TOKEN }, "TESTNET", 200);
    recordTemplateRecent(ADDR_1, { templateId: 9, version: 1, token: TOKEN }, "TESTNET", 300);

    let selected: { templateId: number; version: number } | null = null;

    await renderLib({
      address: ADDR_1,
      network: "TESTNET",
      checkLatestVersion: async (id) => (id === 4 ? 2 : 1),
      fetchApprovedTemplate: async (id, version) => ({
        id,
        version,
        token: TOKEN,
        durationSeconds: "864000",
        cancelable: true,
        useOracle: false,
        minDeposit: "1000",
        maxDeposit: "10000",
      }),
      onSelectTemplate: (sel) => {
        selected = { templateId: sel.templateId, version: sel.version };
      },
    });

    assert.ok(container.textContent?.includes("Favourites (2)"));
    assert.ok(container.textContent?.includes("Recents (1)"));
    assert.ok(container.textContent?.includes("Template #4 v1"));
    assert.ok(container.textContent?.includes("Template #4 v2"));
    assert.ok(container.textContent?.includes("Outdated — v2 available"));

    const useLatestBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Use latest (v2)")
    );
    assert.ok(useLatestBtn);
    await act(async () => {
      fireClick(useLatestBtn!);
    });
    assert.deepEqual(selected, { templateId: 4, version: 2 });

    const clearRecentsBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Clear recents")
    );
    assert.ok(clearRecentsBtn);
    await act(async () => {
      fireClick(clearRecentsBtn!);
    });
    assert.equal(container.textContent?.includes("Template #9 v1"), false);
    assert.ok(container.textContent?.includes("Template #4 v2"));
  });

  it("renders entries with 'Unverified' badge when RPC template check fails", async () => {
    toggleFavouriteTemplate(ADDR_1, { templateId: 12, version: 1, token: TOKEN }, "TESTNET", 100);

    await renderLib({
      address: ADDR_1,
      network: "TESTNET",
      checkLatestVersion: async () => {
        throw new Error("RPC down");
      },
    });

    assert.ok(container.textContent?.includes("Template #12 v1"));
    assert.ok(container.textContent?.includes("Unverified (RPC unavailable)"));
  });

  it("re-scopes immediately when wallet switches or disconnects mid-session", async () => {
    toggleFavouriteTemplate(ADDR_1, { templateId: 1, version: 1, token: TOKEN }, "TESTNET", 100);
    toggleFavouriteTemplate(ADDR_2, { templateId: 2, version: 1, token: TOKEN }, "TESTNET", 200);

    await renderLib({
      address: ADDR_1,
      network: "TESTNET",
      checkLatestVersion: async () => 1,
    });
    assert.ok(container.textContent?.includes("Template #1 v1"));
    assert.equal(container.textContent?.includes("Template #2 v1"), false);

    await renderLib({
      address: ADDR_2,
      network: "TESTNET",
      checkLatestVersion: async () => 1,
    });
    assert.ok(container.textContent?.includes("Template #2 v1"));
    assert.equal(container.textContent?.includes("Template #1 v1"), false);

    await renderLib({
      address: null,
      network: "TESTNET",
      checkLatestVersion: async () => 1,
    });
    assert.equal(container.textContent?.includes("Template #2 v1"), false);
    assert.ok(container.textContent?.includes("Connect your wallet"));
  });

  it("populates an empty library via Pin Template lookup", async () => {
    await renderLib({
      address: ADDR_1,
      network: "TESTNET",
      checkLatestVersion: async (id) => (id === 8 ? 3 : null),
      fetchApprovedTemplate: async (id, ver) =>
        id === 8 && ver === 3
          ? {
              id: 8,
              version: 3,
              token: TOKEN,
              durationSeconds: "86400",
              cancelable: true,
              useOracle: false,
              minDeposit: "1000000",
              maxDeposit: "10000000",
            }
          : null,
    });

    const idInput = container.querySelector('input[aria-label="Template ID"]') as HTMLInputElement;
    assert.ok(idInput);
    await act(async () => {
      (idInput as HTMLInputElement).value = "8";
      const propKey = Object.keys(idInput).find((k) => k.startsWith("__reactProps$"));
      const props = propKey
        ? (idInput as unknown as Record<string, { onChange?: (e: unknown) => void }>)[propKey]
        : null;
      props?.onChange?.({ target: idInput, currentTarget: idInput });
    });

    const pinBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("★ Pin Template")
    );
    assert.ok(pinBtn);
    await act(async () => {
      fireClick(pinBtn!);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    assert.ok(container.textContent?.includes("Favourites (1)"));
    assert.ok(container.textContent?.includes("Template #8 v3"));
  });
});
