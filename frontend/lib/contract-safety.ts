/**
 * Contract safety state (issue #1015): pending timelocked upgrade and
 * emergency pause, read from live chain state — never a hardcoded flag.
 *
 * The pure helpers here turn the decoded `pending_upgrade` / `is_frozen` /
 * `frozen_until` reads into banner content so the rendering rules are
 * unit-testable without a network. The chain reads themselves live in
 * `lib/stellar.ts` (`fetchContractSafetyState`).
 */

export interface PendingUpgradeState {
  /** Hex-encoded 32-byte Wasm hash of the proposed upgrade. */
  wasmHashHex: string;
  /** Ledger timestamp (seconds) at which execution becomes possible. */
  unlockTimeSeconds: number;
}

export interface ContractSafetyState {
  /** Emergency pause (freeze) currently in effect on-chain. */
  paused: boolean;
  /**
   * Ledger timestamp (seconds) at which the pause auto-expires, or null
   * when not paused / unknown. Earned funds are never trapped past this.
   */
  pausedUntilSeconds: number | null;
  pendingUpgrade: PendingUpgradeState | null;
}

export const EMPTY_CONTRACT_SAFETY_STATE: ContractSafetyState = {
  paused: false,
  pausedUntilSeconds: null,
  pendingUpgrade: null,
};

/** True when either banner (paused / pending upgrade) should be shown. */
export function hasSafetyBanner(state: ContractSafetyState): boolean {
  return state.paused || state.pendingUpgrade !== null;
}

function formatTimestamp(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/** Short, copyable form of a Wasm hash: first/last 8 hex chars. */
export function shortenWasmHash(hex: string): string {
  return hex.length > 20 ? `${hex.slice(0, 8)}…${hex.slice(-8)}` : hex;
}

export interface SafetyBannerLine {
  kind: "paused" | "pending-upgrade";
  headline: string;
  detail: string;
}

/** Banner lines for a safety state, most urgent (paused) first. */
export function safetyBannerLines(
  state: ContractSafetyState,
  nowSeconds: number
): SafetyBannerLine[] {
  const lines: SafetyBannerLine[] = [];
  if (state.paused) {
    const until =
      state.pausedUntilSeconds !== null && state.pausedUntilSeconds > nowSeconds
        ? ` It auto-expires at ${formatTimestamp(state.pausedUntilSeconds)}; already-earned funds can be claimed after that at the latest.`
        : "";
    lines.push({
      kind: "paused",
      headline: "Contract paused",
      detail:
        "New streams and claims are temporarily blocked by an emergency pause." +
        until,
    });
  }
  if (state.pendingUpgrade) {
    const { wasmHashHex, unlockTimeSeconds } = state.pendingUpgrade;
    const when =
      unlockTimeSeconds > nowSeconds
        ? `cannot execute before ${formatTimestamp(unlockTimeSeconds)}`
        : `became executable at ${formatTimestamp(unlockTimeSeconds)}`;
    lines.push({
      kind: "pending-upgrade",
      headline: "Contract upgrade pending",
      detail:
        `Proposed Wasm ${shortenWasmHash(wasmHashHex)} ${when}. ` +
        "Verify the full hash against the published release before it executes.",
    });
  }
  return lines;
}

/**
 * Decode the native value of `pending_upgrade` (Option<PendingUpgrade>)
 * as returned by `scValToNative`: null, or a map with `new_wasm_hash`
 * (bytes) and `unlock_time` (u64). Returns null on any unexpected shape
 * rather than rendering a banner from data we do not understand.
 */
export function decodePendingUpgrade(native: unknown): PendingUpgradeState | null {
  if (native === null || native === undefined) return null;
  if (typeof native !== "object") return null;
  const record = native as Record<string, unknown>;
  const hash = record.new_wasm_hash;
  const unlock = record.unlock_time;
  let wasmHashHex: string | null = null;
  if (hash instanceof Uint8Array) {
    wasmHashHex = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
  } else if (typeof hash === "string" && /^[0-9a-fA-F]+$/.test(hash)) {
    wasmHashHex = hash.toLowerCase();
  }
  const unlockTimeSeconds =
    typeof unlock === "bigint"
      ? Number(unlock)
      : typeof unlock === "number"
        ? unlock
        : NaN;
  if (!wasmHashHex || !Number.isFinite(unlockTimeSeconds)) return null;
  return { wasmHashHex, unlockTimeSeconds };
}
