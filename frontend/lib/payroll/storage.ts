/**
 * Local, off-chain persistence for salary bands, following the localStorage
 * conventions in `lib/storage.ts`: keys are scoped by network so testnet bands
 * never leak into publicnet. Bands are an operator guardrail only; contracts
 * never read them.
 */
import { NETWORK_LABEL } from "../stellar.ts";
import {
  validateSalaryBand,
  type SalaryBand,
} from "../stream-validation.ts";

const keyFor = () => `streampay:${NETWORK_LABEL}:salaryBands`;

export function loadSalaryBands(): SalaryBand[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(keyFor());
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    // localStorage is user-editable and may contain stale or malformed data.
    // Validate the complete shape before any component reads band properties.
    return parsed.filter((value): value is SalaryBand => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const band = value as Record<string, unknown>;
      if (
        typeof band.id !== "string" ||
        !band.id.trim() ||
        typeof band.role !== "string" ||
        typeof band.asset !== "string" ||
        typeof band.period !== "string" ||
        typeof band.min !== "string" ||
        typeof band.max !== "string" ||
        typeof band.createdAt !== "number" ||
        !Number.isFinite(band.createdAt)
      ) return false;
      return validateSalaryBand({
        role: band.role,
        asset: band.asset,
        period: band.period as SalaryBand["period"],
        min: band.min,
        max: band.max,
      }) === null;
    });
  } catch {
    return [];
  }
}

export function saveSalaryBands(bands: SalaryBand[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(keyFor(), JSON.stringify(bands));
  } catch {
    // Storage may be unavailable (private mode); bands stay in memory.
  }
}
