/**
 * Local, per-wallet & per-network personal template library (favourites & recents).
 *
 * Follows the network+address-scoped localStorage pattern in `frontend/lib/storage.ts`
 * so testnet entries never surface on publicnet and entries never leak across wallets.
 *
 * Privacy / minimality: stores ONLY template identity (`templateId`, `version`,
 * `token`, `lastUsedAt`, `favourite`) — never amounts, recipients, or personal data.
 */

export const MAX_RECENT_TEMPLATES = 10;

export interface PersonalTemplateEntry {
  templateId: number;
  version: number;
  token: string;
  lastUsedAt: number;
  favourite: boolean;
}

export interface TemplateIdentityInput {
  templateId: number;
  version: number;
  token: string;
}

export type TemplateVersionStatus =
  | "latest"
  | "stale"
  | "unverified";

const librarySubscribers = new Set<() => void>();

export function subscribePersonalTemplateLibrary(subscriber: () => void): () => void {
  librarySubscribers.add(subscriber);
  return () => {
    librarySubscribers.delete(subscriber);
  };
}

function notifySubscribers(): void {
  librarySubscribers.forEach((sub) => sub());
}

/**
 * Resolves a network scope label (`"public"` or `"testnet"`) from an optional
 * network passphrase or label, falling back to `NEXT_PUBLIC_NETWORK`.
 */
export function resolveTemplateNetworkLabel(network?: string | null): "public" | "testnet" {
  if (network) {
    const normalized = network.trim().toUpperCase();
    if (normalized === "PUBLIC" || normalized.includes("PUBLIC GLOBAL STELLAR NETWORK")) {
      return "public";
    }
    return "testnet";
  }
  return process.env.NEXT_PUBLIC_NETWORK === "PUBLIC" ? "public" : "testnet";
}

export function templateLibraryStorageKey(
  address: string,
  network?: string | null
): string {
  const netLabel = resolveTemplateNetworkLabel(network);
  return `streampay:${netLabel}:${address}:templateLibrary`;
}

function isValidEntry(raw: unknown): raw is PersonalTemplateEntry {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.templateId === "number" &&
    Number.isInteger(obj.templateId) &&
    obj.templateId >= 0 &&
    typeof obj.version === "number" &&
    Number.isInteger(obj.version) &&
    obj.version >= 1 &&
    typeof obj.token === "string" &&
    obj.token.trim().length > 0 &&
    typeof obj.lastUsedAt === "number" &&
    Number.isFinite(obj.lastUsedAt) &&
    typeof obj.favourite === "boolean"
  );
}

function sanitizeEntry(entry: PersonalTemplateEntry): PersonalTemplateEntry {
  return {
    templateId: entry.templateId,
    version: entry.version,
    token: entry.token.trim(),
    lastUsedAt: entry.lastUsedAt,
    favourite: entry.favourite,
  };
}

function sortLibraryEntries(entries: PersonalTemplateEntry[]): PersonalTemplateEntry[] {
  return [...entries].sort((a, b) => {
    if (a.favourite !== b.favourite) return a.favourite ? -1 : 1;
    if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
    if (a.templateId !== b.templateId) return a.templateId - b.templateId;
    return b.version - a.version;
  });
}

function enforceRecentCap(entries: PersonalTemplateEntry[]): PersonalTemplateEntry[] {
  const favourites = entries.filter((e) => e.favourite);
  const recents = entries
    .filter((e) => !e.favourite)
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, MAX_RECENT_TEMPLATES);
  return sortLibraryEntries([...favourites, ...recents]);
}

function writeLibrary(
  address: string,
  entries: PersonalTemplateEntry[],
  network?: string | null
): PersonalTemplateEntry[] {
  const sorted = enforceRecentCap(entries);
  if (typeof window === "undefined") return sorted;
  try {
    window.localStorage.setItem(
      templateLibraryStorageKey(address, network),
      JSON.stringify(sorted)
    );
  } catch {
    // Gracefully no-op when localStorage is unavailable or quota is exceeded.
  }
  notifySubscribers();
  return sorted;
}

/**
 * Loads the personal template library for `(network, address)`, ordered
 * favourites-first then recents (most-recent-first). Corrupt or legacy JSON
 * degrades safely to an empty array.
 */
export function loadPersonalTemplateLibrary(
  address: string | null | undefined,
  network?: string | null
): PersonalTemplateEntry[] {
  if (!address || typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(templateLibraryStorageKey(address, network));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    // Deduplicate by (templateId, version) while stripping any unexpected fields.
    const deduped = new Map<string, PersonalTemplateEntry>();
    for (const item of parsed) {
      if (!isValidEntry(item)) continue;
      const clean = sanitizeEntry(item);
      const key = `${clean.templateId}:${clean.version}`;
      const existing = deduped.get(key);
      if (!existing) {
        deduped.set(key, clean);
      } else {
        deduped.set(key, {
          ...clean,
          favourite: existing.favourite || clean.favourite,
          lastUsedAt: Math.max(existing.lastUsedAt, clean.lastUsedAt),
        });
      }
    }
    return enforceRecentCap(Array.from(deduped.values()));
  } catch {
    return [];
  }
}

/**
 * Toggles the favourite flag for `(templateId, version)`.
 * Same `templateId` at different versions is tracked as distinct entries.
 */
export function toggleFavouriteTemplate(
  address: string | null | undefined,
  input: TemplateIdentityInput,
  network?: string | null,
  now = Date.now()
): PersonalTemplateEntry[] {
  if (!address) return [];
  const entries = loadPersonalTemplateLibrary(address, network);
  const idx = entries.findIndex(
    (e) => e.templateId === input.templateId && e.version === input.version
  );

  if (idx >= 0) {
    const current = entries[idx];
    const nextFavourite = !current.favourite;
    entries[idx] = {
      ...current,
      token: input.token.trim() || current.token,
      favourite: nextFavourite,
      lastUsedAt: nextFavourite ? now : current.lastUsedAt,
    };
  } else {
    entries.push({
      templateId: input.templateId,
      version: input.version,
      token: input.token.trim(),
      lastUsedAt: now,
      favourite: true,
    });
  }

  return writeLibrary(address, entries, network);
}

/**
 * Records that the user started creating/instantiating from `(templateId, version)`.
 * Deduplicates, preserves any existing favourite flag, and keeps recents capped.
 */
export function recordTemplateRecent(
  address: string | null | undefined,
  input: TemplateIdentityInput,
  network?: string | null,
  now = Date.now()
): PersonalTemplateEntry[] {
  if (!address) return [];
  const entries = loadPersonalTemplateLibrary(address, network);
  const idx = entries.findIndex(
    (e) => e.templateId === input.templateId && e.version === input.version
  );

  if (idx >= 0) {
    entries[idx] = {
      ...entries[idx],
      token: input.token.trim() || entries[idx].token,
      lastUsedAt: now,
    };
  } else {
    entries.push({
      templateId: input.templateId,
      version: input.version,
      token: input.token.trim(),
      lastUsedAt: now,
      favourite: false,
    });
  }

  return writeLibrary(address, entries, network);
}

/**
 * Removes a single `(templateId, version)` entry from the personal library.
 */
export function removeTemplateEntry(
  address: string | null | undefined,
  templateId: number,
  version: number,
  network?: string | null
): PersonalTemplateEntry[] {
  if (!address) return [];
  const entries = loadPersonalTemplateLibrary(address, network).filter(
    (e) => !(e.templateId === templateId && e.version === version)
  );
  return writeLibrary(address, entries, network);
}

/**
 * Clears all non-favourite recent entries while keeping pinned favourites.
 */
export function clearRecentTemplates(
  address: string | null | undefined,
  network?: string | null
): PersonalTemplateEntry[] {
  if (!address) return [];
  const favourites = loadPersonalTemplateLibrary(address, network).filter(
    (e) => e.favourite
  );
  return writeLibrary(address, favourites, network);
}

/**
 * Clears all entries (both favourites and recents) for `(network, address)`.
 */
export function clearAllTemplateLibrary(
  address: string | null | undefined,
  network?: string | null
): PersonalTemplateEntry[] {
  if (!address) return [];
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(templateLibraryStorageKey(address, network));
    } catch {
      // Gracefully no-op when localStorage is unavailable.
    }
  }
  notifySubscribers();
  return [];
}
