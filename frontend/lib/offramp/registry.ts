import anchorsConfig from "./anchors.json" with { type: "json" };
import type { AnchorRegistryEntry } from "./types.ts";

export type RegistryValidationResult =
  | { ok: true; entries: AnchorRegistryEntry[] }
  | { ok: false; errors: string[] };

export function validateRegistryEntry(raw: unknown): string[] {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object") {
    errors.push("entry must be an object");
    return errors;
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.homeDomain !== "string" || !r.homeDomain) errors.push("homeDomain must be a non-empty string");
  if (typeof r.displayName !== "string" || !r.displayName) errors.push("displayName must be a non-empty string");
  if (typeof r.network !== "string" || !r.network) errors.push("network must be a non-empty string");
  if (typeof r.enabled !== "boolean") errors.push("enabled must be a boolean");
  if (r.allowedDomains !== undefined && !Array.isArray(r.allowedDomains)) errors.push("allowedDomains must be an array");
  return errors;
}

export function loadRegistry(config?: unknown): AnchorRegistryEntry[] {
  const source = config === undefined ? anchorsConfig : config;
  if (!Array.isArray(source)) {
    throw new Error("anchor registry config must be an array");
  }
  const entries: AnchorRegistryEntry[] = [];
  for (const raw of source) {
    const errs = validateRegistryEntry(raw);
    if (errs.length > 0) throw new Error(`invalid anchor registry entry: ${errs.join("; ")}`);
    entries.push(raw as AnchorRegistryEntry);
  }
  return entries;
}

export function getEnabledAnchors(registry?: AnchorRegistryEntry[]): AnchorRegistryEntry[] {
  const r = registry ?? loadRegistry();
  return r.filter((e) => e.enabled);
}
