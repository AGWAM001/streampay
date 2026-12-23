/**
 * Testnet-only funding and passphrase guard for the playground (#822).
 *
 * Mainnet passphrases and non-testnet RPC hosts are rejected hard. The funding
 * proxy only calls the fixed Stellar Testnet Friendbot URL.
 */
import { Networks, StrKey } from "@stellar/stellar-sdk";

export const FRIENDBOT_URL = "https://friendbot.stellar.org";
export const STANDALONE_PASSPHRASE = "Standalone Network ; February 2017";
const ALLOWED_PASSPHRASES = new Set<string>([Networks.TESTNET, STANDALONE_PASSPHRASE]);

export function isTestnetPassphrase(passphrase: string): boolean {
  return ALLOWED_PASSPHRASES.has(passphrase);
}

export function assertTestnetPassphrase(passphrase: string): void {
  if (!isTestnetPassphrase(passphrase)) {
    throw new Error(
      "Playground refused: only Stellar Testnet (or local standalone) passphrases are allowed. Mainnet is never accepted.",
    );
  }
}

function rpcHost(rpcUrl: string): string {
  try {
    return new URL(rpcUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isTestnetHost(host: string): boolean {
  if (!host) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  return /(^|[.-])testnet([.-]|$)/.test(host);
}

function isMainnetHost(host: string): boolean {
  if (!host) return false;
  return (
    host === "soroban.stellar.org" ||
    host === "horizon.stellar.org" ||
    /(^|[.-])(mainnet|public)([.-]|$)/.test(host)
  );
}

export interface FundingGuard {
  safe: boolean;
  reason?: string;
}

export function assessTestnetFunding(
  networkLabel: "testnet" | "public",
  rpcUrl: string,
  passphrase: string,
): FundingGuard {
  if (networkLabel !== "testnet") {
    return { safe: false, reason: "PUBLIC network is refused; the playground is Testnet only." };
  }
  if (!isTestnetPassphrase(passphrase)) {
    return { safe: false, reason: "Mainnet or unknown passphrase is refused." };
  }
  const host = rpcHost(rpcUrl);
  if (isMainnetHost(host) || !isTestnetHost(host)) {
    return { safe: false, reason: "RPC endpoint is not an explicit Testnet or local endpoint." };
  }
  return { safe: true };
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

/** Small fixed-window limiter for the funding proxy. One process, no storage. */
export class FixedWindowRateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(limit = 5, windowMs = 60_000, now: () => number = () => Date.now()) {
    this.limit = Math.max(1, Math.trunc(limit));
    this.windowMs = Math.max(1_000, Math.trunc(windowMs));
    this.now = now;
  }

  check(key: string): RateLimitDecision {
    const current = this.now();
    if (this.hits.size > 10_000) {
      for (const [entryKey, entry] of this.hits) {
        if (entry.resetAt <= current) this.hits.delete(entryKey);
      }
    }
    let entry = this.hits.get(key);
    if (!entry || entry.resetAt <= current) {
      entry = { count: 0, resetAt: current + this.windowMs };
      this.hits.set(key, entry);
    }
    entry.count += 1;
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - current) / 1000));
    if (entry.count > this.limit) {
      return { allowed: false, limit: this.limit, remaining: 0, retryAfterSeconds };
    }
    return {
      allowed: true,
      limit: this.limit,
      remaining: this.limit - entry.count,
      retryAfterSeconds,
    };
  }

  reset(): void {
    this.hits.clear();
  }
}

export function clientKeyFromHeaders(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const real = headers.get("x-real-ip")?.trim();
  return real || "unknown";
}

export function isValidFundingAddress(address: string): boolean {
  return StrKey.isValidEd25519PublicKey(address);
}

const configuredLimit = Number(process.env.PLAYGROUND_FUND_RATE_LIMIT ?? "5");
const configuredWindow = Number(process.env.PLAYGROUND_FUND_WINDOW_MS ?? "60000");
export const playgroundFundingLimiter = new FixedWindowRateLimiter(
  Number.isFinite(configuredLimit) && configuredLimit > 0 ? configuredLimit : 5,
  Number.isFinite(configuredWindow) && configuredWindow > 0 ? configuredWindow : 60_000,
);
