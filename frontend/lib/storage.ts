/**
 * Session persistence for the stream list.
 *
 * The on-chain indexes (`fetchStreamsFor`) are the canonical discovery path;
 * this localStorage cache is a UX convenience so the list survives page
 * reloads without a chain scan for returning users. Keys are scoped by
 * network and wallet address — ids from testnet never show up on publicnet.
 */
export const NETWORK_LABEL =
  process.env.NEXT_PUBLIC_NETWORK === "PUBLIC" ? "public" : "testnet";

/**
 * Telemetry defaults to enabled to preserve the tracing behavior that existed
 * before the consent control. Stored values are intentionally site-wide.
 */
export const TELEMETRY_CONSENT_STORAGE_KEY = "streampay:telemetryConsent";
let telemetryConsentOverride: boolean | undefined;
const telemetryConsentSubscribers = new Set<() => void>();

export function subscribeTelemetryConsent(subscriber: () => void): () => void {
  telemetryConsentSubscribers.add(subscriber);
  return () => telemetryConsentSubscribers.delete(subscriber);
}

export function loadTelemetryConsent(): boolean {
  if (telemetryConsentOverride !== undefined) return telemetryConsentOverride;
  if (typeof window === "undefined") return true;
  try {
    const value = window.localStorage.getItem(TELEMETRY_CONSENT_STORAGE_KEY);
    return value === null || value === "true" ? true : value === "false" ? false : true;
  } catch {
    return true;
  }
}

export function saveTelemetryConsent(enabled: boolean): void {
  telemetryConsentOverride = enabled;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TELEMETRY_CONSENT_STORAGE_KEY, String(enabled));
  } catch {
    // Keep the live toggle usable when browser storage is unavailable.
  }
  telemetryConsentSubscribers.forEach((subscriber) => subscriber());
}

const dustDismissKey = (address: string) =>
  `streampay:${NETWORK_LABEL}:${address}:dustDismissals`;

const keyFor = (address: string) =>
  `streampay:${NETWORK_LABEL}:${address}:streamIds`;

/** Dismissals/snoozes for dust suggestions, asset -> expiry (ms epoch). */
export function loadDustDismissals(address: string): Record<string, number> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(dustDismissKey(address));
    return raw ? (JSON.parse(raw) as Record<string, number>) : {};
  } catch {
    return {};
  }
}

export function saveDustDismissals(
  address: string,
  value: Record<string, number>
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(dustDismissKey(address), JSON.stringify(value));
  } catch {
    // ignore
  }
}

export function snoozeDustSuggestion(
  address: string,
  asset: string,
  until: number
): void {
  const current = loadDustDismissals(address);
  current[asset] = until;
  saveDustDismissals(address, current);
}

export function dismissDustSuggestion(
  address: string,
  asset: string,
  periodMs: number = Number.POSITIVE_INFINITY
): void {
  const until =
    Number.isFinite(periodMs) ? Date.now() + periodMs : Number.MAX_SAFE_INTEGER;
  snoozeDustSuggestion(address, asset, until);
}

export function isDustDismissed(
  address: string,
  asset: string,
  now: number = Date.now()
): boolean {
  const current = loadDustDismissals(address);
  const until = current[asset];
  if (until === undefined) return false;
  if (until >= Number.MAX_SAFE_INTEGER) return true;
  return now < until;
}

export function clearDustDismissal(address: string, asset: string): void {
  const current = loadDustDismissals(address);
  delete current[asset];
  saveDustDismissals(address, current);
}



/** Stream ids previously saved for this address (oldest first). */
export function loadStreamIds(address: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(keyFor(address));
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

/** Remembers a stream id (deduplicated, insertion-ordered). */
export function saveStreamId(address: string, id: string): void {
  if (typeof window === "undefined") return;
  const ids = loadStreamIds(address);
  if (!ids.includes(id)) {
    ids.push(id);
    window.localStorage.setItem(keyFor(address), JSON.stringify(ids));
  }
}

/**
 * Clears locally cached stream IDs for a specific address or all addresses on
 * this network. Does not affect onchain state (which is immutable).
 */
export function clearLocalStreamCache(address?: string): number {
  if (typeof window === "undefined") return 0;
  try {
    if (address) {
      const key = keyFor(address);
      const existed = window.localStorage.getItem(key) !== null;
      window.localStorage.removeItem(key);
      return existed ? 1 : 0;
    }
    const prefix = `streampay:${NETWORK_LABEL}:`;
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(prefix) && k.endsWith(":streamIds")) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      window.localStorage.removeItem(k);
    }
    return toRemove.length;
  } catch {
    return 0;
  }
}

/**
 * Employer onboarding state (issue #903), scoped per wallet+network like
 * the stream-id cache above: dismissing on testnet must not hide the
 * onboarding on publicnet, and one wallet's dismissal must not hide it
 * for another wallet on the same browser.
 */
export interface EmployerOnboardingState {
  dismissed: boolean;
  /** First stream created — onboarding never returns for this wallet. */
  retired: boolean;
}

const employerOnboardingKeyFor = (address: string) =>
  `streampay:${NETWORK_LABEL}:${address}:employerOnboarding`;

export function loadEmployerOnboardingState(
  address: string | null
): EmployerOnboardingState {
  const empty = { dismissed: false, retired: false };
  if (!address || typeof window === "undefined") return empty;
  try {
    const raw = window.localStorage.getItem(employerOnboardingKeyFor(address));
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<EmployerOnboardingState>;
    return {
      dismissed: parsed.dismissed === true,
      retired: parsed.retired === true,
    };
  } catch {
    return empty;
  }
}

export function saveEmployerOnboardingState(
  address: string,
  state: EmployerOnboardingState
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      employerOnboardingKeyFor(address),
      JSON.stringify(state)
    );
  } catch {
    // Storage unavailable (private mode): onboarding simply reappears
    // next visit rather than breaking the dashboard.
  }
}
