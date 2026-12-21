import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_RECENT_TEMPLATES,
  clearAllTemplateLibrary,
  clearRecentTemplates,
  loadPersonalTemplateLibrary,
  recordTemplateRecent,
  removeTemplateEntry,
  templateLibraryStorageKey,
  toggleFavouriteTemplate,
} from "./personal-library.ts";

class MemoryStorage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(k: string) {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v));
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  key(index: number) {
    return Array.from(this.map.keys())[index] ?? null;
  }
}

describe("Personal Template Library Store", () => {
  const addrA = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
  const addrB = "GBZXN7PIRZGNMHGA72ST2EQTV6QGQUVIBGF72ST2EQTV6QGQUVIBGF72";
  const tokenXlm = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";

  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
    (globalThis as unknown as { window: { localStorage: MemoryStorage } }).window = {
      localStorage: storage,
    };
  });

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it("scopes entries strictly by wallet address and network", () => {
    toggleFavouriteTemplate(
      addrA,
      { templateId: 1, version: 1, token: tokenXlm },
      "TESTNET",
      1000
    );

    assert.equal(loadPersonalTemplateLibrary(addrA, "TESTNET").length, 1);
    assert.equal(loadPersonalTemplateLibrary(addrA, "PUBLIC").length, 0);
    assert.equal(loadPersonalTemplateLibrary(addrB, "TESTNET").length, 0);
  });

  it("persists only template identity fields and strips personal/extra fields", () => {
    const rawKey = templateLibraryStorageKey(addrA, "TESTNET");
    storage.setItem(
      rawKey,
      JSON.stringify([
        {
          templateId: 7,
          version: 2,
          token: tokenXlm,
          lastUsedAt: 5000,
          favourite: true,
          recipient: "GSECRET",
          amount: "999999",
        },
      ])
    );

    const loaded = loadPersonalTemplateLibrary(addrA, "TESTNET");
    assert.equal(loaded.length, 1);
    assert.deepEqual(Object.keys(loaded[0]).sort(), [
      "favourite",
      "lastUsedAt",
      "templateId",
      "token",
      "version",
    ]);
  });

  it("keeps the same templateId at two different versions distinctly", () => {
    toggleFavouriteTemplate(addrA, { templateId: 4, version: 1, token: tokenXlm }, "TESTNET", 100);
    toggleFavouriteTemplate(addrA, { templateId: 4, version: 2, token: tokenXlm }, "TESTNET", 200);

    const loaded = loadPersonalTemplateLibrary(addrA, "TESTNET");
    assert.equal(loaded.length, 2);
    assert.deepEqual(
      loaded.map((e) => e.version),
      [2, 1]
    );
  });

  it("deduplicates recents, orders favourites first then most-recent-first, and enforces cap", () => {
    toggleFavouriteTemplate(addrA, { templateId: 99, version: 1, token: tokenXlm }, "TESTNET", 50);

    for (let i = 1; i <= MAX_RECENT_TEMPLATES + 3; i++) {
      recordTemplateRecent(
        addrA,
        { templateId: i, version: 1, token: tokenXlm },
        "TESTNET",
        1000 + i
      );
    }
    // Re-use template 5 at a newer timestamp -> deduplicated and moved to top of recents
    recordTemplateRecent(
      addrA,
      { templateId: 5, version: 1, token: tokenXlm },
      "TESTNET",
      9999
    );

    const loaded = loadPersonalTemplateLibrary(addrA, "TESTNET");
    const favourites = loaded.filter((e) => e.favourite);
    const recents = loaded.filter((e) => !e.favourite);

    assert.equal(favourites.length, 1);
    assert.equal(favourites[0].templateId, 99);
    assert.equal(loaded[0].templateId, 99);

    assert.equal(recents.length, MAX_RECENT_TEMPLATES);
    assert.equal(recents[0].templateId, 5);
    // Oldest recents (1, 2, 3) were evicted
    assert.equal(recents.some((e) => e.templateId === 1), false);
    assert.equal(recents.some((e) => e.templateId === 2), false);
    assert.equal(recents.some((e) => e.templateId === 3), false);
  });

  it("supports removeTemplateEntry, clearRecentTemplates, and clearAllTemplateLibrary", () => {
    toggleFavouriteTemplate(addrA, { templateId: 1, version: 1, token: tokenXlm }, "TESTNET", 100);
    recordTemplateRecent(addrA, { templateId: 2, version: 1, token: tokenXlm }, "TESTNET", 200);
    recordTemplateRecent(addrA, { templateId: 3, version: 1, token: tokenXlm }, "TESTNET", 300);

    removeTemplateEntry(addrA, 2, 1, "TESTNET");
    assert.equal(loadPersonalTemplateLibrary(addrA, "TESTNET").length, 2);

    clearRecentTemplates(addrA, "TESTNET");
    const afterClearRecents = loadPersonalTemplateLibrary(addrA, "TESTNET");
    assert.equal(afterClearRecents.length, 1);
    assert.equal(afterClearRecents[0].templateId, 1);

    clearAllTemplateLibrary(addrA, "TESTNET");
    assert.equal(loadPersonalTemplateLibrary(addrA, "TESTNET").length, 0);
  });

  it("degrades corrupt or legacy stored JSON to an empty array without throwing", () => {
    const rawKey = templateLibraryStorageKey(addrA, "TESTNET");

    storage.setItem(rawKey, "{not-valid-json");
    assert.deepEqual(loadPersonalTemplateLibrary(addrA, "TESTNET"), []);

    storage.setItem(rawKey, JSON.stringify({ legacy: true }));
    assert.deepEqual(loadPersonalTemplateLibrary(addrA, "TESTNET"), []);

    storage.setItem(
      rawKey,
      JSON.stringify([null, { templateId: "bad" }, { templateId: 3, version: 1, token: tokenXlm, lastUsedAt: 1, favourite: false }])
    );
    const loaded = loadPersonalTemplateLibrary(addrA, "TESTNET");
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].templateId, 3);
  });

  it("no-ops gracefully when localStorage throws (quota exceeded / private mode)", () => {
    (globalThis as unknown as { window: { localStorage: unknown } }).window = {
      localStorage: {
        getItem() {
          throw new Error("SecurityError");
        },
        setItem() {
          throw new Error("QuotaExceededError");
        },
        removeItem() {
          throw new Error("SecurityError");
        },
      },
    };

    assert.deepEqual(loadPersonalTemplateLibrary(addrA, "TESTNET"), []);
    assert.doesNotThrow(() =>
      toggleFavouriteTemplate(addrA, { templateId: 1, version: 1, token: tokenXlm }, "TESTNET")
    );
    assert.doesNotThrow(() =>
      recordTemplateRecent(addrA, { templateId: 2, version: 1, token: tokenXlm }, "TESTNET")
    );
  });
});
