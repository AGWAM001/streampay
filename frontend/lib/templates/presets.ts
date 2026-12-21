/**
 * Local stream-template parameter presets (#859).
 *
 * A preset mirrors the on-chain `StreamTemplate` parameter fields
 * (`contracts/streaming-payments/src/templates.rs`): token, duration,
 * cancelable, use_oracle, min_deposit, max_deposit. It also carries a
 * user-chosen name and a free-form "organisation" label.
 *
 * - Storage is local-only, scoped by network + wallet address (same key shape
 *   as `lib/storage.ts`). "Organisation" is just a local label; there is no
 *   server-side sharing or account system behind it.
 * - Amounts are decimal strings in smallest units (`bigint` discipline), never
 *   floats. Duration is a string of seconds. No recipient lists or personal
 *   data are stored — stream parameters only.
 * - Older stored schema versions are migrated (v0 array or `schemaVersion: 0`)
 *   and unknown future versions / corrupt entries are ignored safely.
 */

export const PRESET_SCHEMA_VERSION = 1;
export const MAX_PRESETS_PER_SCOPE = 20;
export const MAX_PRESET_NAME_LENGTH = 60;
export const MAX_ORGANISATION_LABEL_LENGTH = 40;

export interface TemplatePreset {
  schemaVersion: typeof PRESET_SCHEMA_VERSION;
  id: string;
  name: string;
  /** Local grouping label only — never an account identifier. */
  organisation: string;
  /** `"native"` or a token contract id (`C…`). */
  token: string;
  /** Stream duration in seconds, smallest unit as a base-10 string. */
  duration: string;
  cancelable: boolean;
  useOracle: boolean;
  /** Minimum deposit in smallest token units, base-10 string. */
  minDeposit: string;
  /** Maximum deposit in smallest token units, base-10 string. */
  maxDeposit: string;
}

export interface PresetInput {
  name: string;
  organisation: string;
  token: string;
  duration: string;
  cancelable: boolean;
  useOracle: boolean;
  minDeposit: string;
  maxDeposit: string;
}

export type PresetErrorCode =
  | "name-required"
  | "name-too-long"
  | "organisation-required"
  | "organisation-too-long"
  | "preset-limit"
  | "duplicate-name"
  | "token-required"
  | "invalid-duration"
  | "invalid-amount"
  | "not-found";

export interface PresetError {
  code: PresetErrorCode;
  message: string;
}

export type PresetMutationResult =
  | { ok: true; preset: TemplatePreset; presets: TemplatePreset[] }
  | { ok: false; error: PresetError; presets: TemplatePreset[] };

export interface PresetScope {
  /** Stellar public key (G…) of the connected wallet. */
  wallet: string;
  /** Network label; defaults to the app's active network label. */
  network?: string;
}

export type PresetStorage = Pick<Storage, "getItem" | "setItem">;

export function currentNetworkLabel(): string {
  return process.env.NEXT_PUBLIC_NETWORK === "PUBLIC" ? "public" : "testnet";
}

export function presetsStorageKey(scope: PresetScope): string {
  const network = scope.network ?? currentNetworkLabel();
  return `streampay:presets:v${PRESET_SCHEMA_VERSION}:${network}:${scope.wallet}`;
}

function defaultStorage(): PresetStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function error(code: PresetErrorCode, message: string): PresetError {
  return { code, message };
}

function newPresetId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `preset_${uuid}`;
  return `preset_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function isDecimalDigits(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/.test(value);
}

function normalizeStoredItem(raw: unknown, legacy: boolean): TemplatePreset | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (item.schemaVersion !== undefined) {
    const version = Number(item.schemaVersion);
    if (!Number.isInteger(version) || version > PRESET_SCHEMA_VERSION) return null;
  }
  const id = typeof item.id === "string" && item.id.trim() ? item.id : legacy ? newPresetId() : null;
  const name = typeof item.name === "string" ? item.name.trim() : "";
  const organisation =
    typeof item.organisation === "string"
      ? item.organisation.trim()
      : typeof item.organization === "string"
        ? item.organization.trim()
        : "";
  const token = typeof item.token === "string" ? item.token.trim() : "";
  const duration = isDecimalDigits(item.duration) ? item.duration : null;
  const minDeposit = isDecimalDigits(item.minDeposit) ? item.minDeposit : null;
  const maxDeposit = isDecimalDigits(item.maxDeposit) ? item.maxDeposit : null;
  if (!id || !name || !organisation || !token || !duration || !minDeposit || !maxDeposit) return null;
  if (BigInt(duration) <= 0n || BigInt(minDeposit) <= 0n || BigInt(maxDeposit) < BigInt(minDeposit)) return null;
  if (name.length > MAX_PRESET_NAME_LENGTH || organisation.length > MAX_ORGANISATION_LABEL_LENGTH) return null;
  return {
    schemaVersion: PRESET_SCHEMA_VERSION,
    id,
    name,
    organisation,
    token,
    duration,
    cancelable: Boolean(item.cancelable),
    // v0 presets predate the oracle flag and default to ledger time.
    useOracle: "useOracle" in item ? Boolean(item.useOracle) : legacy ? false : Boolean(item.useOracle),
    minDeposit,
    maxDeposit,
  };
}

interface ParsedStore {
  presets: TemplatePreset[];
  /** True when a legacy shape was migrated and should be written back. */
  migrated: boolean;
}

function parseStored(raw: string | null): ParsedStore {
  if (!raw) return { presets: [], migrated: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { presets: [], migrated: false };
  }

  // v0 stored a bare array of presets without an envelope version.
  if (Array.isArray(parsed)) {
    const presets = parsed
      .map((item) => normalizeStoredItem(item, true))
      .filter((p): p is TemplatePreset => p !== null);
    return { presets, migrated: true };
  }
  if (parsed === null || typeof parsed !== "object") return { presets: [], migrated: false };
  const envelope = parsed as { schemaVersion?: unknown; presets?: unknown };
  const schemaVersion = Number(envelope.schemaVersion);
  if (Number.isInteger(schemaVersion) && schemaVersion > PRESET_SCHEMA_VERSION) {
    // Unknown newer schema: never crash, never treat its entries as v1.
    return { presets: [], migrated: false };
  }
  const legacy = !Number.isInteger(schemaVersion) || schemaVersion < PRESET_SCHEMA_VERSION;
  if (!Array.isArray(envelope.presets)) return { presets: [], migrated: false };
  const presets: TemplatePreset[] = [];
  for (const rawItem of envelope.presets) {
    const item = normalizeStoredItem(rawItem, legacy);
    if (item) presets.push(item);
  }
  return { presets, migrated: legacy };
}

function writePresets(scope: PresetScope, presets: TemplatePreset[], storage: PresetStorage | null): void {
  if (!storage) return;
  try {
    storage.setItem(
      presetsStorageKey(scope),
      JSON.stringify({ schemaVersion: PRESET_SCHEMA_VERSION, presets })
    );
  } catch {
    // Storage unavailable (quota/private mode): keep the in-memory UI usable.
  }
}

/** Load presets for one wallet+network scope, migrating/ignoring bad data safely. */
export function loadPresets(scope: PresetScope, storage: PresetStorage | null = defaultStorage()): TemplatePreset[] {
  if (!storage) return [];
  let raw: string | null = null;
  try {
    raw = storage.getItem(presetsStorageKey(scope));
  } catch {
    return [];
  }
  const parsed = parseStored(raw);
  if (parsed.migrated) writePresets(scope, parsed.presets, storage);
  return parsed.presets;
}

/** Group presets by organisation label, sorted; empty groups never appear. */
export function groupPresetsByOrganisation(
  presets: TemplatePreset[]
): Array<{ organisation: string; presets: TemplatePreset[] }> {
  const groups = new Map<string, TemplatePreset[]>();
  for (const preset of presets) {
    const list = groups.get(preset.organisation) ?? [];
    list.push(preset);
    groups.set(preset.organisation, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([organisation, list]) => ({
      organisation,
      presets: [...list].sort((a, b) => a.name.localeCompare(b.name)),
    }));
}

function validateInput(input: PresetInput, existing: TemplatePreset[], ignoreId?: string): PresetError | null {
  const name = input.name.trim();
  const organisation = input.organisation.trim();
  if (!name) return error("name-required", "Enter a preset name.");
  if (name.length > MAX_PRESET_NAME_LENGTH) {
    return error(
      "name-too-long",
      `Preset name must be at most ${MAX_PRESET_NAME_LENGTH} characters.`
    );
  }
  if (!organisation) return error("organisation-required", "Enter an organisation label.");
  if (organisation.length > MAX_ORGANISATION_LABEL_LENGTH) {
    return error(
      "organisation-too-long",
      `Organisation label must be at most ${MAX_ORGANISATION_LABEL_LENGTH} characters.`
    );
  }
  if (!input.token.trim()) return error("token-required", "Choose a token before saving a preset.");
  if (!isDecimalDigits(input.duration) || BigInt(input.duration) <= 0n) {
    return error("invalid-duration", "Duration must be a positive whole number of seconds.");
  }
  if (
    !isDecimalDigits(input.minDeposit) ||
    !isDecimalDigits(input.maxDeposit) ||
    BigInt(input.minDeposit) <= 0n ||
    BigInt(input.maxDeposit) < BigInt(input.minDeposit)
  ) {
    return error(
      "invalid-amount",
      "Deposit bounds must be positive whole numbers in smallest units, and max must be at least min."
    );
  }
  const clash = existing.find(
    (p) =>
      p.id !== ignoreId &&
      p.organisation.toLowerCase() === organisation.toLowerCase() &&
      p.name.toLowerCase() === name.toLowerCase()
  );
  if (clash) {
    return error(
      "duplicate-name",
      `A preset named "${name}" already exists for organisation "${organisation}".`
    );
  }
  return null;
}

function withNameSuffix(existing: TemplatePreset[], organisation: string, base: string): string {
  const taken = new Set(
    existing
      .filter((p) => p.organisation.toLowerCase() === organisation.toLowerCase())
      .map((p) => p.name.toLowerCase())
  );
  let candidate = `${base} (copy)`;
  let n = 2;
  while (taken.has(candidate.toLowerCase())) {
    candidate = `${base} (copy ${n})`;
    n++;
  }
  if (candidate.length > MAX_PRESET_NAME_LENGTH) {
    const suffix = n > 2 ? ` (${n - 1})` : " (2)";
    candidate = `${base.slice(0, MAX_PRESET_NAME_LENGTH - suffix.length).trimEnd()}${suffix}`;
    while (taken.has(candidate.toLowerCase())) {
      const next = n++;
      candidate = `${base.slice(0, MAX_PRESET_NAME_LENGTH - 6).trimEnd()} (${next})`;
    }
  }
  return candidate;
}

/** Save a new preset from the current form values. */
export function createPreset(
  scope: PresetScope,
  input: PresetInput,
  storage: PresetStorage | null = defaultStorage()
): PresetMutationResult {
  const presets = loadPresets(scope, storage);
  if (presets.length >= MAX_PRESETS_PER_SCOPE) {
    return {
      ok: false,
      presets,
      error: error(
        "preset-limit",
        `Preset limit reached (${MAX_PRESETS_PER_SCOPE} per wallet and network). Delete a preset before adding another.`
      ),
    };
  }
  const invalid = validateInput(input, presets);
  if (invalid) return { ok: false, error: invalid, presets };
  const preset: TemplatePreset = {
    schemaVersion: PRESET_SCHEMA_VERSION,
    id: newPresetId(),
    name: input.name.trim(),
    organisation: input.organisation.trim(),
    token: input.token.trim(),
    duration: input.duration,
    cancelable: input.cancelable,
    useOracle: input.useOracle,
    minDeposit: input.minDeposit,
    maxDeposit: input.maxDeposit,
  };
  const next = [...presets, preset];
  writePresets(scope, next, storage);
  return { ok: true, preset, presets: next };
}

/** Rename a preset; duplicate names in the same organisation are rejected. */
export function renamePreset(
  scope: PresetScope,
  id: string,
  newName: string,
  storage: PresetStorage | null = defaultStorage()
): PresetMutationResult {
  const presets = loadPresets(scope, storage);
  const index = presets.findIndex((p) => p.id === id);
  if (index === -1) {
    return { ok: false, presets, error: error("not-found", "Preset not found.") };
  }
  const current = presets[index];
  const candidate: PresetInput = { ...current, name: newName };
  const invalid = validateInput(candidate, presets, id);
  if (invalid) return { ok: false, error: invalid, presets };
  const updated: TemplatePreset = { ...current, name: newName.trim() };
  const next = presets.map((p, i) => (i === index ? updated : p));
  writePresets(scope, next, storage);
  return { ok: true, preset: updated, presets: next };
}

/** Duplicate a preset under the same organisation with a unique name. */
export function duplicatePreset(
  scope: PresetScope,
  id: string,
  storage: PresetStorage | null = defaultStorage()
): PresetMutationResult {
  const presets = loadPresets(scope, storage);
  const source = presets.find((p) => p.id === id);
  if (!source) {
    return { ok: false, presets, error: error("not-found", "Preset not found.") };
  }
  if (presets.length >= MAX_PRESETS_PER_SCOPE) {
    return {
      ok: false,
      presets,
      error: error(
        "preset-limit",
        `Preset limit reached (${MAX_PRESETS_PER_SCOPE} per wallet and network). Delete a preset before adding another.`
      ),
    };
  }
  const copy: TemplatePreset = {
    ...source,
    id: newPresetId(),
    name: withNameSuffix(presets, source.organisation, source.name),
  };
  const next = [...presets, copy];
  writePresets(scope, next, storage);
  return { ok: true, preset: copy, presets: next };
}

/** Delete a preset. The organisation group disappears with its last preset. */
export function deletePreset(
  scope: PresetScope,
  id: string,
  storage: PresetStorage | null = defaultStorage()
): { ok: boolean; presets: TemplatePreset[]; error?: PresetError } {
  const presets = loadPresets(scope, storage);
  if (!presets.some((p) => p.id === id)) {
    return { ok: false, presets, error: error("not-found", "Preset not found.") };
  }
  const next = presets.filter((p) => p.id !== id);
  writePresets(scope, next, storage);
  return { ok: true, presets: next };
}

/** Convert an exact seconds string to the form's days input, exactly. */
export function secondsToDaysString(seconds: string | bigint): string {
  const total = typeof seconds === "bigint" ? seconds : BigInt(seconds);
  const perDay = 86_400n;
  const whole = total / perDay;
  const remainder = total % perDay;
  if (remainder === 0n) return whole.toString();
  // 18 fractional digits is enough for durationSecondsFromDays' ceil() to
  // recover the exact integer second count for every whole-second duration.
  const scale = 10n ** 18n;
  const fraction = ((remainder * scale) / perDay).toString().padStart(18, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export interface PresetFormValues {
  asset: "native" | "contract";
  token: string;
  deposit: string;
  days: string;
  cancelable: boolean;
  useOracle: boolean;
}

/**
 * Map a preset onto `StreamForm` state. Token/duration/cancelable/oracle and
 * the deposit (the preset's min deposit, exact smallest-unit string) are
 * applied as stored; this never submits — the form's normal validation runs
 * on apply and on submit.
 */
export function presetToFormValues(preset: TemplatePreset): PresetFormValues {
  const isNative = preset.token === "native" || preset.token.toLowerCase() === "native";
  return {
    asset: isNative ? "native" : "contract",
    token: isNative ? "" : preset.token,
    deposit: preset.minDeposit,
    days: secondsToDaysString(preset.duration),
    cancelable: preset.cancelable,
    useOracle: preset.useOracle,
  };
}
