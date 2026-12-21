/**
 * Per-period compliance evidence checklist for payroll operators (Issue #870).
 *
 * Local-only organisational aid stored in browser localStorage scoped by
 * network and wallet address using the exact key pattern from `lib/storage.ts`:
 *   `streampay:${network}:${address}:evidenceChecklist`
 *
 * Notes and checklist state never leave the browser. Auto items derive their
 * status from existing indexed/on-chain stream data (`AnalyticsStream` +
 * `buildAggregatedTimeSeries`) and are never user-checkable or removable.
 */

import {
  buildAggregatedTimeSeries,
  type AnalyticsStream,
} from "../analytics.ts";
import { APP_NETWORK_LABEL } from "../network.ts";

// ── Named caps & constants ────────────────────────────────────────────────────

export const MAX_NOTE_LENGTH = 500;
export const MAX_ITEMS_PER_PERIOD = 50;
export const MAX_PERIODS_PER_SCOPE = 60;
export const MAX_LABEL_LENGTH = 120;

export const CHECKLIST_STORAGE_VERSION = 1 as const;

export const BOUNDARY_COPY = {
  organisationalAid:
    "This checklist is an organisational aid, not compliance certification, tax advice, or a regulatory report.",
  nonCustodial:
    "StreamPay does not collect KYC documents or custody payroll funds.",
  localNotesWarning:
    "Notes are stored only in this browser; do not enter sensitive personal data in notes.",
} as const;

// ── Types ─────────────────────────────────────────────────────────────────────

export type ChecklistNetwork = "testnet" | "public";
export type ChecklistItemKind = "auto" | "manual";
export type ManualItemState = "done" | "pending" | "not-applicable";
export type AutoItemStatus = "done" | "pending" | "no-activity" | "unknown";

export type AutoItemKey =
  | "streams-created"
  | "claims-reconciled"
  | "failed-payments"
  | "tax-lot-export";

export interface ChecklistItem {
  id: string;
  label: string;
  kind: ChecklistItemKind;
  /** User-controlled state for manual items; ignored for auto items (always derived). */
  state: ManualItemState;
  note?: string;
  autoKey?: AutoItemKey;
  linkHref?: string;
  linkLabel?: string;
}

export interface Period {
  id: string;
  label: string;
  /** ISO date YYYY-MM-DD (inclusive start). */
  start: string;
  /** ISO date YYYY-MM-DD (inclusive end). */
  end: string;
  /** ISO timestamp when this period was created. */
  createdAt: string;
  items: ChecklistItem[];
}

export interface ChecklistScope {
  address: string;
  network?: ChecklistNetwork;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export type ChecklistErrorCode =
  | "INVALID_SCOPE"
  | "INVALID_PERIOD"
  | "PERIOD_NOT_FOUND"
  | "ITEM_NOT_FOUND"
  | "PERIOD_LIMIT_REACHED"
  | "ITEM_LIMIT_REACHED"
  | "NOTE_TOO_LONG"
  | "LABEL_INVALID"
  | "AUTO_ITEM_NOT_CHECKABLE"
  | "AUTO_ITEM_NOT_REMOVABLE"
  | "STORAGE_UNAVAILABLE";

export type StoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ChecklistErrorCode; error: string };

export interface DerivedAutoItem {
  key: AutoItemKey;
  status: AutoItemStatus;
  detail: string;
  linkHref: string;
  linkLabel: string;
}

export type DerivedAutoMap = Record<AutoItemKey, DerivedAutoItem>;

export interface DerivationInput {
  indexerAvailable: boolean;
  isStaleFallback?: boolean;
  streams: readonly AnalyticsStream[];
}

export interface OutstandingChecklistItem {
  item: ChecklistItem;
  status: ManualItemState | AutoItemStatus;
}

export interface PeriodSummary {
  total: number;
  completed: number;
  outstandingCount: number;
  outstandingItems: OutstandingChecklistItem[];
}

// ── Storage scoping (mirrors lib/storage.ts) ──────────────────────────────────

/**
 * Mirrors `lib/storage.ts`:
 *   `const keyFor = (address: string) => \`streampay:${NETWORK_LABEL}:${address}:streamIds\`;`
 */
export function checklistStorageKey(
  address: string,
  network: ChecklistNetwork = APP_NETWORK_LABEL
): string {
  return `streampay:${network}:${address}:evidenceChecklist`;
}

function resolveStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function resolveScopeKey(scope: ChecklistScope): string | null {
  const address = scope.address.trim();
  if (!address) return null;
  const network = scope.network ?? APP_NETWORK_LABEL;
  return checklistStorageKey(address, network);
}

// ── Date & monthly preset helpers ─────────────────────────────────────────────

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Computes `{ label, start, end }` for a 1-indexed calendar month (`month`: 1..12).
 * Handles 28-day February, 29-day leap-year February, and 30/31-day months accurately.
 */
export function monthlyPeriodPreset(
  year: number,
  month: number
): { label: string; start: string; end: string } {
  if (!Number.isInteger(year) || year < 1970 || year > 9999) {
    throw new RangeError("Year must be an integer between 1970 and 9999.");
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError("Month must be an integer between 1 and 12.");
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const ym = `${year}-${pad2(month)}`;
  return {
    label: ym,
    start: `${ym}-01`,
    end: `${ym}-${pad2(daysInMonth)}`,
  };
}

// ── Default items ─────────────────────────────────────────────────────────────

const AUTO_LINK_TARGETS: Record<AutoItemKey, { href: string; label: string }> = {
  "streams-created": {
    href: "/analytics#analytics-streams",
    label: "View analytics streams",
  },
  "claims-reconciled": {
    href: "/analytics#analytics-charts",
    label: "View accrued vs claimed charts",
  },
  "failed-payments": {
    href: "/analytics#analytics-projections",
    label: "View stream status & projections",
  },
  "tax-lot-export": {
    href: "/#tax-lot-export-title",
    label: "Open portfolio tax-lot export",
  },
};

export function createDefaultItems(): ChecklistItem[] {
  return [
    {
      id: "auto-streams-created",
      label: "Streams created in period",
      kind: "auto",
      state: "pending",
      autoKey: "streams-created",
      linkHref: AUTO_LINK_TARGETS["streams-created"].href,
      linkLabel: AUTO_LINK_TARGETS["streams-created"].label,
    },
    {
      id: "auto-claims-reconciled",
      label: "Claims reconciled to period total",
      kind: "auto",
      state: "pending",
      autoKey: "claims-reconciled",
      linkHref: AUTO_LINK_TARGETS["claims-reconciled"].href,
      linkLabel: AUTO_LINK_TARGETS["claims-reconciled"].label,
    },
    {
      id: "auto-failed-payments",
      label: "Cancelled or paused streams in period",
      kind: "auto",
      state: "pending",
      autoKey: "failed-payments",
      linkHref: AUTO_LINK_TARGETS["failed-payments"].href,
      linkLabel: AUTO_LINK_TARGETS["failed-payments"].label,
    },
    {
      id: "auto-tax-lot-export",
      label: "Tax-lot export generated",
      kind: "auto",
      state: "pending",
      autoKey: "tax-lot-export",
      linkHref: AUTO_LINK_TARGETS["tax-lot-export"].href,
      linkLabel: AUTO_LINK_TARGETS["tax-lot-export"].label,
    },
    {
      id: "manual-exceptions-noted",
      label: "Exceptions noted",
      kind: "manual",
      state: "pending",
    },
  ];
}

// ── Safe JSON serialization / deserialization ─────────────────────────────────

const VALID_KINDS = new Set<string>(["auto", "manual"]);
const VALID_STATES = new Set<string>(["done", "pending", "not-applicable"]);
const VALID_AUTO_KEYS = new Set<string>([
  "streams-created",
  "claims-reconciled",
  "failed-payments",
  "tax-lot-export",
]);

function isChecklistItem(value: unknown): value is ChecklistItem {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== "string" || !candidate.id) return false;
  if (typeof candidate.label !== "string" || !candidate.label) return false;
  if (typeof candidate.kind !== "string" || !VALID_KINDS.has(candidate.kind)) return false;
  if (typeof candidate.state !== "string" || !VALID_STATES.has(candidate.state)) return false;
  if (candidate.note !== undefined && typeof candidate.note !== "string") return false;
  if (
    candidate.autoKey !== undefined &&
    (typeof candidate.autoKey !== "string" || !VALID_AUTO_KEYS.has(candidate.autoKey))
  ) {
    return false;
  }
  if (candidate.linkHref !== undefined && typeof candidate.linkHref !== "string") return false;
  if (candidate.linkLabel !== undefined && typeof candidate.linkLabel !== "string") return false;
  return true;
}

function isPeriod(value: unknown): value is Period {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== "string" || !candidate.id) return false;
  if (typeof candidate.label !== "string" || !candidate.label) return false;
  if (typeof candidate.start !== "string" || !isValidIsoDate(candidate.start)) return false;
  if (typeof candidate.end !== "string" || !isValidIsoDate(candidate.end)) return false;
  if (typeof candidate.createdAt !== "string" || !candidate.createdAt) return false;
  if (!Array.isArray(candidate.items)) return false;
  return candidate.items.every(isChecklistItem);
}

interface StoredChecklistEnvelope {
  version: typeof CHECKLIST_STORAGE_VERSION;
  periods: Period[];
}

function readPeriods(key: string, storage: StorageLike | null): Period[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return [];
    const envelope = parsed as Record<string, unknown>;
    if (envelope.version !== CHECKLIST_STORAGE_VERSION) return [];
    if (!Array.isArray(envelope.periods)) return [];
    return envelope.periods.filter(isPeriod);
  } catch {
    return [];
  }
}

function writePeriods(
  key: string,
  periods: Period[],
  storage: StorageLike | null
): boolean {
  if (!storage) return false;
  try {
    const payload: StoredChecklistEnvelope = {
      version: CHECKLIST_STORAGE_VERSION,
      periods,
    };
    storage.setItem(key, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

let idCounter = 0;

function generateId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now()}-${idCounter}`;
}

// ── Scoped Store Operations ───────────────────────────────────────────────────

/** Lists all compliance periods stored for this wallet + network scope. Never throws. */
export function listPeriods(
  scope: ChecklistScope,
  storage?: StorageLike
): Period[] {
  const key = resolveScopeKey(scope);
  if (!key) return [];
  return readPeriods(key, resolveStorage(storage));
}

export interface CreatePeriodInput {
  label?: string;
  start: string;
  end: string;
  createdAt?: string;
}

/** Creates a new period with default auto and manual items. Overlapping periods are allowed. */
export function createPeriod(
  scope: ChecklistScope,
  input: CreatePeriodInput,
  storage?: StorageLike
): StoreResult<Period> {
  const key = resolveScopeKey(scope);
  if (!key) {
    return {
      ok: false,
      code: "INVALID_SCOPE",
      error: "Connect or enter a wallet address before creating a compliance period.",
    };
  }
  const store = resolveStorage(storage);
  if (!store) {
    return {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      error: "Browser storage is unavailable.",
    };
  }

  const start = input.start.trim();
  const end = input.end.trim();
  if (!isValidIsoDate(start) || !isValidIsoDate(end)) {
    return {
      ok: false,
      code: "INVALID_PERIOD",
      error: "Start and end must be valid ISO dates (YYYY-MM-DD).",
    };
  }
  if (end < start) {
    return {
      ok: false,
      code: "INVALID_PERIOD",
      error: "Period end date cannot be earlier than start date.",
    };
  }

  const label = (input.label?.trim() || `${start} to ${end}`).trim();
  if (label.length > MAX_LABEL_LENGTH) {
    return {
      ok: false,
      code: "LABEL_INVALID",
      error: `Period label exceeds maximum length of ${MAX_LABEL_LENGTH} characters.`,
    };
  }

  const existing = readPeriods(key, store);
  if (existing.length >= MAX_PERIODS_PER_SCOPE) {
    return {
      ok: false,
      code: "PERIOD_LIMIT_REACHED",
      error: `Maximum of ${MAX_PERIODS_PER_SCOPE} periods per wallet and network reached. Delete an older period first.`,
    };
  }

  const period: Period = {
    id: generateId("period"),
    label,
    start,
    end,
    createdAt: input.createdAt ?? new Date().toISOString(),
    items: createDefaultItems(),
  };

  const next = [period, ...existing];
  if (!writePeriods(key, next, store)) {
    return {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      error: "Unable to save period to browser storage.",
    };
  }
  return { ok: true, value: period };
}

/** Deletes a period by id from the current wallet + network scope. */
export function deletePeriod(
  scope: ChecklistScope,
  periodId: string,
  storage?: StorageLike
): StoreResult<Period[]> {
  const key = resolveScopeKey(scope);
  if (!key) {
    return { ok: false, code: "INVALID_SCOPE", error: "Wallet address is required." };
  }
  const store = resolveStorage(storage);
  if (!store) {
    return { ok: false, code: "STORAGE_UNAVAILABLE", error: "Browser storage is unavailable." };
  }
  const existing = readPeriods(key, store);
  const next = existing.filter((p) => p.id !== periodId);
  if (next.length === existing.length) {
    return { ok: false, code: "PERIOD_NOT_FOUND", error: "Compliance period not found." };
  }
  if (!writePeriods(key, next, store)) {
    return { ok: false, code: "STORAGE_UNAVAILABLE", error: "Unable to update browser storage." };
  }
  return { ok: true, value: next };
}

/** Adds a new manual item to a period, enforcing MAX_ITEMS_PER_PERIOD and MAX_LABEL_LENGTH. */
export function addManualItem(
  scope: ChecklistScope,
  periodId: string,
  label: string,
  storage?: StorageLike
): StoreResult<Period> {
  const key = resolveScopeKey(scope);
  if (!key) {
    return { ok: false, code: "INVALID_SCOPE", error: "Wallet address is required." };
  }
  const store = resolveStorage(storage);
  if (!store) {
    return { ok: false, code: "STORAGE_UNAVAILABLE", error: "Browser storage is unavailable." };
  }
  const trimmed = label.trim();
  if (!trimmed) {
    return { ok: false, code: "LABEL_INVALID", error: "Checklist item label cannot be empty." };
  }
  if (trimmed.length > MAX_LABEL_LENGTH) {
    return {
      ok: false,
      code: "LABEL_INVALID",
      error: `Checklist item label exceeds maximum length of ${MAX_LABEL_LENGTH} characters.`,
    };
  }

  const periods = readPeriods(key, store);
  const idx = periods.findIndex((p) => p.id === periodId);
  if (idx === -1) {
    return { ok: false, code: "PERIOD_NOT_FOUND", error: "Compliance period not found." };
  }

  const period = periods[idx];
  if (period.items.length >= MAX_ITEMS_PER_PERIOD) {
    return {
      ok: false,
      code: "ITEM_LIMIT_REACHED",
      error: `Maximum of ${MAX_ITEMS_PER_PERIOD} items per period reached.`,
    };
  }

  const item: ChecklistItem = {
    id: generateId("manual"),
    label: trimmed,
    kind: "manual",
    state: "pending",
  };
  const updated: Period = { ...period, items: [...period.items, item] };
  const next = periods.map((p, i) => (i === idx ? updated : p));
  if (!writePeriods(key, next, store)) {
    return { ok: false, code: "STORAGE_UNAVAILABLE", error: "Unable to save checklist item." };
  }
  return { ok: true, value: updated };
}

/** Removes a manual item from a period. Auto items cannot be removed. */
export function removeItem(
  scope: ChecklistScope,
  periodId: string,
  itemId: string,
  storage?: StorageLike
): StoreResult<Period> {
  const key = resolveScopeKey(scope);
  if (!key) {
    return { ok: false, code: "INVALID_SCOPE", error: "Wallet address is required." };
  }
  const store = resolveStorage(storage);
  if (!store) {
    return { ok: false, code: "STORAGE_UNAVAILABLE", error: "Browser storage is unavailable." };
  }

  const periods = readPeriods(key, store);
  const idx = periods.findIndex((p) => p.id === periodId);
  if (idx === -1) {
    return { ok: false, code: "PERIOD_NOT_FOUND", error: "Compliance period not found." };
  }

  const period = periods[idx];
  const target = period.items.find((it) => it.id === itemId);
  if (!target) {
    return { ok: false, code: "ITEM_NOT_FOUND", error: "Checklist item not found." };
  }
  if (target.kind === "auto") {
    return {
      ok: false,
      code: "AUTO_ITEM_NOT_REMOVABLE",
      error: "Auto-derived items cannot be removed.",
    };
  }

  const updated: Period = {
    ...period,
    items: period.items.filter((it) => it.id !== itemId),
  };
  const next = periods.map((p, i) => (i === idx ? updated : p));
  if (!writePeriods(key, next, store)) {
    return { ok: false, code: "STORAGE_UNAVAILABLE", error: "Unable to update browser storage." };
  }
  return { ok: true, value: updated };
}

/** Sets state on a manual item. Refuses state changes on auto items. */
export function setItemState(
  scope: ChecklistScope,
  periodId: string,
  itemId: string,
  state: ManualItemState,
  storage?: StorageLike
): StoreResult<Period> {
  const key = resolveScopeKey(scope);
  if (!key) {
    return { ok: false, code: "INVALID_SCOPE", error: "Wallet address is required." };
  }
  const store = resolveStorage(storage);
  if (!store) {
    return { ok: false, code: "STORAGE_UNAVAILABLE", error: "Browser storage is unavailable." };
  }

  const periods = readPeriods(key, store);
  const idx = periods.findIndex((p) => p.id === periodId);
  if (idx === -1) {
    return { ok: false, code: "PERIOD_NOT_FOUND", error: "Compliance period not found." };
  }

  const period = periods[idx];
  const target = period.items.find((it) => it.id === itemId);
  if (!target) {
    return { ok: false, code: "ITEM_NOT_FOUND", error: "Checklist item not found." };
  }
  if (target.kind === "auto") {
    return {
      ok: false,
      code: "AUTO_ITEM_NOT_CHECKABLE",
      error: "Auto-derived items cannot be checked manually; their status is derived from indexed data.",
    };
  }

  const updated: Period = {
    ...period,
    items: period.items.map((it) => (it.id === itemId ? { ...it, state } : it)),
  };
  const next = periods.map((p, i) => (i === idx ? updated : p));
  if (!writePeriods(key, next, store)) {
    return { ok: false, code: "STORAGE_UNAVAILABLE", error: "Unable to update browser storage." };
  }
  return { ok: true, value: updated };
}

/** Sets or clears a note on any item (auto or manual), enforcing MAX_NOTE_LENGTH. */
export function setItemNote(
  scope: ChecklistScope,
  periodId: string,
  itemId: string,
  note: string,
  storage?: StorageLike
): StoreResult<Period> {
  const key = resolveScopeKey(scope);
  if (!key) {
    return { ok: false, code: "INVALID_SCOPE", error: "Wallet address is required." };
  }
  const store = resolveStorage(storage);
  if (!store) {
    return { ok: false, code: "STORAGE_UNAVAILABLE", error: "Browser storage is unavailable." };
  }
  if (note.length > MAX_NOTE_LENGTH) {
    return {
      ok: false,
      code: "NOTE_TOO_LONG",
      error: `Note exceeds maximum length of ${MAX_NOTE_LENGTH} characters (${note.length}/${MAX_NOTE_LENGTH}).`,
    };
  }

  const periods = readPeriods(key, store);
  const idx = periods.findIndex((p) => p.id === periodId);
  if (idx === -1) {
    return { ok: false, code: "PERIOD_NOT_FOUND", error: "Compliance period not found." };
  }

  const period = periods[idx];
  const target = period.items.find((it) => it.id === itemId);
  if (!target) {
    return { ok: false, code: "ITEM_NOT_FOUND", error: "Checklist item not found." };
  }

  const cleaned = note.trim();
  const updated: Period = {
    ...period,
    items: period.items.map((it) =>
      it.id === itemId
        ? cleaned
          ? { ...it, note: cleaned }
          : { ...it, note: undefined }
        : it
    ),
  };
  const next = periods.map((p, i) => (i === idx ? updated : p));
  if (!writePeriods(key, next, store)) {
    return { ok: false, code: "STORAGE_UNAVAILABLE", error: "Unable to save note." };
  }
  return { ok: true, value: updated };
}

// ── Step 2: Pure Auto-Derivation ──────────────────────────────────────────────

function periodWindowSeconds(period: Pick<Period, "start" | "end">): [number, number] {
  const startSec = Math.floor(Date.parse(`${period.start}T00:00:00Z`) / 1000);
  const endSec = Math.floor(Date.parse(`${period.end}T23:59:59Z`) / 1000);
  return [startSec, endSec];
}

function unknownAutoMap(reason: string): DerivedAutoMap {
  return {
    "streams-created": {
      key: "streams-created",
      status: "unknown",
      detail: reason,
      linkHref: AUTO_LINK_TARGETS["streams-created"].href,
      linkLabel: AUTO_LINK_TARGETS["streams-created"].label,
    },
    "claims-reconciled": {
      key: "claims-reconciled",
      status: "unknown",
      detail: reason,
      linkHref: AUTO_LINK_TARGETS["claims-reconciled"].href,
      linkLabel: AUTO_LINK_TARGETS["claims-reconciled"].label,
    },
    "failed-payments": {
      key: "failed-payments",
      status: "unknown",
      detail: reason,
      linkHref: AUTO_LINK_TARGETS["failed-payments"].href,
      linkLabel: AUTO_LINK_TARGETS["failed-payments"].label,
    },
    "tax-lot-export": {
      key: "tax-lot-export",
      status: "unknown",
      detail: reason,
      linkHref: AUTO_LINK_TARGETS["tax-lot-export"].href,
      linkLabel: AUTO_LINK_TARGETS["tax-lot-export"].label,
    },
  };
}

/**
 * Pure derivation of auto-item statuses for a period from existing indexed/on-chain
 * stream data and `analytics.ts` (`buildAggregatedTimeSeries`).
 *
 * - Indexer unavailable or stale fallback => `unknown` on all auto items.
 * - Zero activity in period => `no-activity` (never a false `done`).
 * - `failed-payments` checks only real stream statuses (`cancelled`, `paused`).
 * - `tax-lot-export` returns `unknown` when withdrawals exist because `TaxLotExport`
 *   does not persist export history locally; returns `no-activity` when none exist.
 */
export function derivePeriodAutoItems(
  period: Pick<Period, "start" | "end">,
  input: DerivationInput
): DerivedAutoMap {
  if (!input.indexerAvailable || input.isStaleFallback) {
    return unknownAutoMap(
      "Indexer data unavailable or stale — verify once connection recovers."
    );
  }

  const [startSec, endSec] = periodWindowSeconds(period);
  const periodStreams = input.streams.filter(
    (s) => s.startTime <= endSec && s.endTime >= startSec
  );

  if (periodStreams.length === 0) {
    return {
      "streams-created": {
        key: "streams-created",
        status: "no-activity",
        detail: "No streams found in this period.",
        linkHref: AUTO_LINK_TARGETS["streams-created"].href,
        linkLabel: AUTO_LINK_TARGETS["streams-created"].label,
      },
      "claims-reconciled": {
        key: "claims-reconciled",
        status: "no-activity",
        detail: "No stream accruals or claims in this period.",
        linkHref: AUTO_LINK_TARGETS["claims-reconciled"].href,
        linkLabel: AUTO_LINK_TARGETS["claims-reconciled"].label,
      },
      "failed-payments": {
        key: "failed-payments",
        status: "no-activity",
        detail: "No streams in this period to inspect for cancellations or pauses.",
        linkHref: AUTO_LINK_TARGETS["failed-payments"].href,
        linkLabel: AUTO_LINK_TARGETS["failed-payments"].label,
      },
      "tax-lot-export": {
        key: "tax-lot-export",
        status: "no-activity",
        detail: "No withdrawals in this period to export.",
        linkHref: AUTO_LINK_TARGETS["tax-lot-export"].href,
        linkLabel: AUTO_LINK_TARGETS["tax-lot-export"].label,
      },
    };
  }

  const createdInPeriod = periodStreams.filter(
    (s) => s.startTime >= startSec && s.startTime <= endSec
  );
  const streamsCreatedStatus: AutoItemStatus =
    createdInPeriod.length > 0 ? "done" : "no-activity";
  const streamsCreatedDetail =
    createdInPeriod.length > 0
      ? `${createdInPeriod.length} stream${createdInPeriod.length === 1 ? "" : "s"} started in period (${periodStreams.length} active/overlapping).`
      : `0 streams started in period (${periodStreams.length} overlapping from earlier).`;

  // Use existing analytics.ts aggregator to compute accrued vs claimed at period end.
  const series = buildAggregatedTimeSeries(periodStreams, startSec, endSec, 2);
  const endPoint = series[series.length - 1];
  const totalAccrued = endPoint?.accrued ?? 0n;
  const totalClaimed = endPoint?.claimed ?? 0n;

  let claimsStatus: AutoItemStatus;
  let claimsDetail: string;
  if (totalAccrued === 0n && totalClaimed === 0n) {
    claimsStatus = "no-activity";
    claimsDetail = "No accrued or claimed amounts recorded in period.";
  } else if (totalClaimed >= totalAccrued && totalClaimed > 0n) {
    claimsStatus = "done";
    claimsDetail = "Claimed total matches accrued total at period end.";
  } else {
    claimsStatus = "pending";
    claimsDetail = "Accrued balance remains unclaimed for this period.";
  }

  // Only check real StreamPay stream statuses: "Cancelled" and "Paused".
  const interruptedStreams = periodStreams.filter((s) => {
    const normalized = s.status.trim().toLowerCase();
    return normalized === "cancelled" || normalized === "paused";
  });
  const failedStatus: AutoItemStatus =
    interruptedStreams.length > 0 ? "pending" : "done";
  const failedDetail =
    interruptedStreams.length > 0
      ? `${interruptedStreams.length} cancelled or paused stream${interruptedStreams.length === 1 ? "" : "s"} detected in period.`
      : "No cancelled or paused streams detected in period.";

  // TaxLotExport downloads directly to disk without persisting history locally,
  // so when withdrawals exist there is no real source to confirm generation -> unknown.
  const taxLotStatus: AutoItemStatus =
    totalClaimed === 0n ? "no-activity" : "unknown";
  const taxLotDetail =
    totalClaimed === 0n
      ? "No claimed withdrawals in this period to export."
      : "Local tax-lot downloads are not tracked automatically — generate an export and note confirmation.";

  return {
    "streams-created": {
      key: "streams-created",
      status: streamsCreatedStatus,
      detail: streamsCreatedDetail,
      linkHref: AUTO_LINK_TARGETS["streams-created"].href,
      linkLabel: AUTO_LINK_TARGETS["streams-created"].label,
    },
    "claims-reconciled": {
      key: "claims-reconciled",
      status: claimsStatus,
      detail: claimsDetail,
      linkHref: AUTO_LINK_TARGETS["claims-reconciled"].href,
      linkLabel: AUTO_LINK_TARGETS["claims-reconciled"].label,
    },
    "failed-payments": {
      key: "failed-payments",
      status: failedStatus,
      detail: failedDetail,
      linkHref: AUTO_LINK_TARGETS["failed-payments"].href,
      linkLabel: AUTO_LINK_TARGETS["failed-payments"].label,
    },
    "tax-lot-export": {
      key: "tax-lot-export",
      status: taxLotStatus,
      detail: taxLotDetail,
      linkHref: AUTO_LINK_TARGETS["tax-lot-export"].href,
      linkLabel: AUTO_LINK_TARGETS["tax-lot-export"].label,
    },
  };
}

// ── Summary Calculation ───────────────────────────────────────────────────────

/**
 * Computes completion count and outstanding items for a period.
 * - Manual `done` and `not-applicable` count as resolved.
 * - Auto `done` counts as resolved.
 * - Auto `unknown`, `pending`, and `no-activity` count as outstanding.
 * - Manual `pending` counts as outstanding.
 */
export function summarizePeriod(
  period: Period,
  derivedAuto?: DerivedAutoMap
): PeriodSummary {
  const outstandingItems: OutstandingChecklistItem[] = [];
  let completed = 0;

  for (const item of period.items) {
    if (item.kind === "auto") {
      const status: AutoItemStatus =
        item.autoKey && derivedAuto ? derivedAuto[item.autoKey].status : "unknown";
      if (status === "done") {
        completed += 1;
      } else {
        outstandingItems.push({ item, status });
      }
    } else {
      if (item.state === "done" || item.state === "not-applicable") {
        completed += 1;
      } else {
        outstandingItems.push({ item, status: item.state });
      }
    }
  }

  return {
    total: period.items.length,
    completed,
    outstandingCount: outstandingItems.length,
    outstandingItems,
  };
}
