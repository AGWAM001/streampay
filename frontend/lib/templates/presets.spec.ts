import { describe, expect, it } from "vitest";

import {
  MAX_ORGANISATION_LABEL_LENGTH,
  MAX_PRESET_NAME_LENGTH,
  MAX_PRESETS_PER_SCOPE,
  createPreset,
  deletePreset,
  duplicatePreset,
  groupPresetsByOrganisation,
  loadPresets,
  presetToFormValues,
  presetsStorageKey,
  renamePreset,
  secondsToDaysString,
  type PresetInput,
  type PresetStorage,
} from "./presets";
import { durationSecondsFromDays } from "../duration";
import { makeFormatter } from "../i18n/format";
import { validateStreamForm } from "../stream-validation";
import { RECIPIENT, TOKEN_CONTRACT, openPolicy, strictPolicy } from "../../.storybook/fixtures";

const SCOPE = { wallet: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", network: "testnet" };

function memoryStorage(): PresetStorage & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function input(overrides: Partial<PresetInput> = {}): PresetInput {
  return {
    name: "Payroll 30 days",
    organisation: "Acme Ops",
    token: TOKEN_CONTRACT,
    duration: String(30 * 86_400),
    cancelable: true,
    useOracle: false,
    minDeposit: "10000000000",
    maxDeposit: "50000000000",
    ...overrides,
  };
}

describe("template preset store", () => {
  it("scopes presets by wallet and network", () => {
    const storage = memoryStorage();
    const created = createPreset(SCOPE, input(), storage);
    expect(created.ok).toBe(true);

    expect(loadPresets(SCOPE, storage)).toHaveLength(1);
    expect(loadPresets({ ...SCOPE, network: "public" }, storage)).toEqual([]);
    expect(loadPresets({ ...SCOPE, wallet: "GOTHER" }, storage)).toEqual([]);
    expect(presetsStorageKey(SCOPE)).toBe(`streampay:presets:v1:testnet:${SCOPE.wallet}`);
    expect(presetsStorageKey({ ...SCOPE, network: "public" })).toContain(":public:");
  });

  it("creates, renames, duplicates and deletes presets; groups drop when empty", () => {
    const storage = memoryStorage();
    const created = createPreset(SCOPE, input(), storage);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = created.preset.id;
    expect(created.preset).toMatchObject({
      schemaVersion: 1,
      name: "Payroll 30 days",
      organisation: "Acme Ops",
      token: TOKEN_CONTRACT,
      duration: String(30 * 86_400),
      cancelable: true,
      useOracle: false,
      minDeposit: "10000000000",
      maxDeposit: "50000000000",
    });

    // Rename.
    const renamed = renamePreset(SCOPE, id, "Payroll monthly", storage);
    expect(renamed.ok).toBe(true);
    if (renamed.ok) expect(renamed.preset.name).toBe("Payroll monthly");
    expect(loadPresets(SCOPE, storage)[0].name).toBe("Payroll monthly");

    // Duplicate gets a unique name in the same organisation.
    const dup1 = duplicatePreset(SCOPE, id, storage);
    expect(dup1.ok).toBe(true);
    if (dup1.ok) expect(dup1.preset.name).toBe("Payroll monthly (copy)");
    const dup2 = duplicatePreset(SCOPE, id, storage);
    expect(dup2.ok).toBe(true);
    if (dup2.ok) expect(dup2.preset.name).toBe("Payroll monthly (copy 2)");
    expect(groupPresetsByOrganisation(loadPresets(SCOPE, storage))).toHaveLength(1);
    expect(groupPresetsByOrganisation(loadPresets(SCOPE, storage))[0].presets).toHaveLength(3);

    // Rename to a duplicate name in the same organisation is rejected, not overwritten.
    const clash = renamePreset(SCOPE, id, "Payroll monthly (copy)", storage);
    expect(clash.ok).toBe(false);
    if (!clash.ok) expect(clash.error.code).toBe("duplicate-name");

    // Deleting the last preset of an organisation removes its group.
    for (const preset of [...loadPresets(SCOPE, storage)]) {
      const deleted = deletePreset(SCOPE, preset.id, storage);
      expect(deleted.ok).toBe(true);
    }
    expect(loadPresets(SCOPE, storage)).toEqual([]);
    expect(groupPresetsByOrganisation(loadPresets(SCOPE, storage))).toEqual([]);
    expect(deletePreset(SCOPE, id, storage).ok).toBe(false);
  });

  it("rejects duplicate names within one organisation but allows the same name in another", () => {
    const storage = memoryStorage();
    expect(createPreset(SCOPE, input(), storage).ok).toBe(true);
    const dup = createPreset(SCOPE, input({ name: "payroll 30 DAYS" }), storage);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error.code).toBe("duplicate-name");
    expect(loadPresets(SCOPE, storage)).toHaveLength(1);

    const otherOrg = createPreset(SCOPE, input({ organisation: "Beta Team" }), storage);
    expect(otherOrg.ok).toBe(true);
    const grouped = groupPresetsByOrganisation(loadPresets(SCOPE, storage));
    expect(grouped.map((g) => g.organisation)).toEqual(["Acme Ops", "Beta Team"]);
  });

  it("caps preset count and name/label lengths with clear messages", () => {
    const storage = memoryStorage();
    for (let i = 0; i < MAX_PRESETS_PER_SCOPE; i++) {
      const res = createPreset(SCOPE, input({ name: `Preset ${i + 1}` }), storage);
      expect(res.ok).toBe(true);
    }
    const over = createPreset(SCOPE, input({ name: "One too many" }), storage);
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.error.code).toBe("preset-limit");
      expect(over.error.message).toContain(String(MAX_PRESETS_PER_SCOPE));
    }
    const dupOver = duplicatePreset(SCOPE, loadPresets(SCOPE, storage)[0].id, storage);
    expect(dupOver.ok).toBe(false);
    if (!dupOver.ok) expect(dupOver.error.code).toBe("preset-limit");

    const fresh = memoryStorage();
    const longName = createPreset(SCOPE, input({ name: "x".repeat(MAX_PRESET_NAME_LENGTH + 1) }), fresh);
    expect(longName.ok).toBe(false);
    if (!longName.ok) {
      expect(longName.error.code).toBe("name-too-long");
      expect(longName.error.message).toContain(String(MAX_PRESET_NAME_LENGTH));
    }
    const longOrg = createPreset(
      SCOPE,
      input({ organisation: "y".repeat(MAX_ORGANISATION_LABEL_LENGTH + 1) }),
      fresh
    );
    expect(longOrg.ok).toBe(false);
    if (!longOrg.ok) {
      expect(longOrg.error.code).toBe("organisation-too-long");
      expect(longOrg.error.message).toContain(String(MAX_ORGANISATION_LABEL_LENGTH));
    }
    const emptyName = createPreset(SCOPE, input({ name: "   " }), fresh);
    expect(emptyName.ok).toBe(false);
    if (!emptyName.ok) expect(emptyName.error.code).toBe("name-required");
    const emptyOrg = createPreset(SCOPE, input({ organisation: "" }), fresh);
    expect(emptyOrg.ok).toBe(false);
    if (!emptyOrg.ok) expect(emptyOrg.error.code).toBe("organisation-required");
  });

  it("rejects invalid amounts and durations (smallest-unit strings only)", () => {
    const storage = memoryStorage();
    for (const bad of [
      input({ minDeposit: "1.5" }),
      input({ minDeposit: "-1" }),
      input({ minDeposit: "0" }),
      input({ minDeposit: "10", maxDeposit: "5" }),
      input({ maxDeposit: "1e9" }),
    ]) {
      const res = createPreset(SCOPE, bad, storage);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("invalid-amount");
    }
    for (const duration of ["0", "-5", "1.5", "abc"]) {
      const res = createPreset(SCOPE, input({ duration }), storage);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("invalid-duration");
    }
    expect(loadPresets(SCOPE, storage)).toEqual([]);
  });

  it("round-trips very large deposits exactly without float precision loss", () => {
    const storage = memoryStorage();
    const huge = "900719925474099312345678901234567890";
    const created = createPreset(SCOPE, input({ name: "Huge", minDeposit: huge, maxDeposit: huge }), storage);
    expect(created.ok).toBe(true);
    const loaded = loadPresets(SCOPE, storage)[0];
    expect(loaded.minDeposit).toBe(huge);
    expect(loaded.maxDeposit).toBe(huge);
    expect(presetToFormValues(loaded).deposit).toBe(huge);
    // Parse as BigInt and back: no digit lost.
    expect(BigInt(presetToFormValues(loaded).deposit).toString()).toBe(huge);
  });

  it("migrates older stored schema versions and ignores corrupt/future data safely", () => {
    const legacy = memoryStorage();
    const legacyItem = {
      id: "old-1",
      name: "Legacy",
      organisation: "Old Org",
      token: "native",
      duration: "86400",
      cancelable: false,
      minDeposit: "100",
      maxDeposit: "100",
    };
    // v0 stored a bare array with no schemaVersion/useOracle fields.
    legacy.setItem(presetsStorageKey(SCOPE), JSON.stringify([legacyItem]));
    const migrated = loadPresets(SCOPE, legacy);
    expect(migrated).toHaveLength(1);
    expect(migrated[0]).toMatchObject({ schemaVersion: 1, id: "old-1", useOracle: false });
    // Migration wrote the v1 envelope back.
    expect(JSON.parse(legacy.dump()[presetsStorageKey(SCOPE)]).schemaVersion).toBe(1);

    // Envelope with schemaVersion 0 migrates the same way.
    const v0 = memoryStorage();
    v0.setItem(
      presetsStorageKey(SCOPE),
      JSON.stringify({ schemaVersion: 0, presets: [{ ...legacyItem, schemaVersion: 0 }] })
    );
    expect(loadPresets(SCOPE, v0)).toHaveLength(1);

    // Corrupt JSON never throws.
    const corrupt = memoryStorage();
    corrupt.setItem(presetsStorageKey(SCOPE), "{not json");
    expect(loadPresets(SCOPE, corrupt)).toEqual([]);

    // Malformed entries are dropped, valid neighbours survive.
    const mixed = memoryStorage();
    mixed.setItem(
      presetsStorageKey(SCOPE),
      JSON.stringify({
        schemaVersion: 1,
        presets: [
          { ...legacyItem, schemaVersion: 1 },
          { name: "missing fields" },
          "not an object",
          { ...legacyItem, id: "bad-amount", schemaVersion: 1, minDeposit: "1.2" },
        ],
      })
    );
    expect(loadPresets(SCOPE, mixed).map((p) => p.id)).toEqual(["old-1"]);

    // Unknown future schema version is ignored, never misread as v1.
    const future = memoryStorage();
    future.setItem(
      presetsStorageKey(SCOPE),
      JSON.stringify({ schemaVersion: 99, presets: [{ ...legacyItem, schemaVersion: 99 }] })
    );
    expect(loadPresets(SCOPE, future)).toEqual([]);

    // No storage at all (SSR) is safe.
    expect(loadPresets(SCOPE, null)).toEqual([]);
  });
});

describe("preset apply behavior", () => {
  it("maps preset fields exactly onto the stream form values", () => {
    const storage = memoryStorage();
    const bigDuration = 30 * 86_400;
    const created = createPreset(
      SCOPE,
      input({
        token: "native",
        duration: String(bigDuration),
        cancelable: false,
        useOracle: true,
        minDeposit: "123456789012345678901234",
        maxDeposit: "123456789012345678901234",
      }),
      storage
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const applied = presetToFormValues(created.preset);
    expect(applied).toEqual({
      asset: "native",
      token: "",
      deposit: "123456789012345678901234",
      days: "30",
      cancelable: false,
      useOracle: true,
    });
    expect(durationSecondsFromDays(applied.days)).toBe(BigInt(bigDuration));

    const contract = presetToFormValues({
      ...created.preset,
      token: TOKEN_CONTRACT,
      cancelable: true,
      useOracle: false,
    });
    expect(contract).toMatchObject({
      asset: "contract",
      token: TOKEN_CONTRACT,
      cancelable: true,
      useOracle: false,
    });
  });

  it("converts whole-second durations to days that round-trip exactly", () => {
    for (const seconds of [1n, 59n, 86_399n, 86_400n, 86_401n, 90_061n, 2_592_000n, 3_153_600_000n]) {
      const days = secondsToDaysString(seconds);
      expect(durationSecondsFromDays(days), `seconds ${seconds} via ${days}`).toBe(seconds);
    }
  });

  it("a preset outside current policy/template bounds yields normal field validation issues", () => {
    const t = makeFormatter("en");
    const options = {
      locale: "en" as const,
      t,
      policy: strictPolicy,
      decimals: 7,
      formatToken: (raw: bigint) => raw.toString(),
    };
    // strictPolicy: minDeposit 10_000_000_000, duration 7–365 days.
    const tooShort = {
      schemaVersion: 1 as const,
      id: "p1",
      name: "Too short",
      organisation: "Acme",
      token: TOKEN_CONTRACT,
      duration: String(3 * 86_400),
      cancelable: true,
      useOracle: false,
      minDeposit: "100",
      maxDeposit: "100",
    };
    const applied = presetToFormValues(tooShort);
    const issues = validateStreamForm(
      {
        asset: applied.asset,
        token: applied.token,
        recipient: RECIPIENT,
        deposit: applied.deposit,
        days: applied.days,
      },
      options
    );
    expect(issues.map((i) => i.field)).toEqual(expect.arrayContaining(["deposit", "duration"]));
    expect(issues.find((i) => i.field === "duration")?.message).toMatch(/governance floor/);
    expect(issues.find((i) => i.field === "deposit")?.message).toMatch(/governance policy floor|below/);

    // A valid preset produces no issues.
    const valid = { ...tooShort, duration: String(30 * 86_400), minDeposit: "10000000000" };
    const validApplied = presetToFormValues(valid);
    expect(
      validateStreamForm(
        {
          asset: validApplied.asset,
          token: validApplied.token,
          recipient: RECIPIENT,
          deposit: validApplied.deposit,
          days: validApplied.days,
        },
        { ...options, policy: openPolicy }
      )
    ).toEqual([]);
  });
});
