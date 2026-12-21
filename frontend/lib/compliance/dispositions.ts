/**
 * Persisted per-operator dispositions for screening results.
 *
 * Dispositions are stored in browser localStorage, scoped by wallet address
 * and network label (`streampay:screening:dispositions:{network}:{address}`),
 * so results reviewed on testnet never surface on publicnet and vice versa.
 * No provider data is persisted here — only the operator's review decision
 * (acknowledged / escalated / dismissed) plus an optional note.
 *
 * Dispositions do not block streams, freeze funds, or make a legal
 * determination; they record operator review only.
 */

import { NETWORK_LABEL } from "@/lib/stellar";
import type { ScreeningDisposition, ScreeningResult } from "./screening";

const STORAGE_VERSION = 1;

function keyFor(address: string): string {
  return `streampay:screening:dispositions:${NETWORK_LABEL}:${address}`;
}

interface DispositionRecord {
  version: number;
  dispositions: Record<string, ScreeningDisposition>; // keyed by providerReferenceId
}

function load(address: string): Record<string, ScreeningDisposition> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(keyFor(address));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as DispositionRecord;
    if (parsed.version !== STORAGE_VERSION || !parsed.dispositions) return {};
    return parsed.dispositions;
  } catch {
    return {};
  }
}

function save(address: string, dispositions: Record<string, ScreeningDisposition>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      keyFor(address),
      JSON.stringify({ version: STORAGE_VERSION, dispositions })
    );
  } catch {
    // Storage unavailable; dispositions are not persisted this session.
  }
}

/** Get all dispositions recorded for an address. */
export function getDispositions(address: string): Record<string, ScreeningDisposition> {
  return load(address);
}

/** Get the disposition for one screening result, if any. */
export function getDisposition(
  address: string,
  providerReferenceId: string
): ScreeningDisposition | undefined {
  return load(address)[providerReferenceId];
}

/**
 * Record (or replace) a disposition for a screening result. Returns the
 * stored disposition.
 */
export function recordDisposition(
  address: string,
  providerReferenceId: string,
  disposition: ScreeningDisposition
): ScreeningDisposition {
  const next = { ...load(address), [providerReferenceId]: disposition };
  save(address, next);
  return disposition;
}

/** Remove a disposition (e.g. operator clears their review). */
export function removeDisposition(
  address: string,
  providerReferenceId: string
): void {
  const next = { ...load(address) };
  delete next[providerReferenceId];
  save(address, next);
}

/** Merge screening results with dispositions, keyed by providerReferenceId. */
export function attachDispositions(
  address: string,
  results: ScreeningResult[]
): (ScreeningResult & { disposition?: ScreeningDisposition })[] {
  const dispositions = load(address);
  return results.map((r) => ({
    ...r,
    disposition: dispositions[r.providerReferenceId],
  }));
}
