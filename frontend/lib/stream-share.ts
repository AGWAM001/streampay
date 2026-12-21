/**
 * Read-only public stream share links (issue #906).
 *
 * Encodes a stream's network, numeric id, and optional 6-character contract
 * prefix into a compact, deterministic, URL-safe reference:
 *
 *   /share/<network>-<streamId>
 *   /share/<network>-<streamId>-<contractHint>
 *
 * Deliberately excludes amounts and addresses so neither URLs nor social
 * link-preview cards leak stream balances or participant keys.
 */

import {
  APP_CONTRACT_ID,
  APP_NETWORK_LABEL,
  networkDisplayName,
} from "./network.ts";
import { computeAccruedAt } from "./accrual.ts";
import type { StreamView } from "./stream-types.ts";

export type PublicStreamNetwork = "testnet" | "public";

export interface PublicStreamShareRef {
  network: PublicStreamNetwork;
  streamId: string;
  contractHint?: string;
}

const U64_MAX = (1n << 64n) - 1n;
const CANONICAL_ID_RE = /^(0|[1-9]\d*)$/;
const CONTRACT_HINT_RE = /^C[A-Z2-7]{5}$/;

function isValidU64Id(value: string): boolean {
  if (!CANONICAL_ID_RE.test(value)) return false;
  try {
    const id = BigInt(value);
    return id >= 0n && id <= U64_MAX;
  } catch {
    return false;
  }
}

/**
 * Encodes a network-explicit public share reference for a stream.
 */
export function encodePublicStreamRef(params: {
  streamId: string | number | bigint;
  network?: PublicStreamNetwork;
  contractId?: string;
}): string {
  const network: PublicStreamNetwork = params.network ?? APP_NETWORK_LABEL;
  if (network !== "testnet" && network !== "public") {
    throw new Error(`Unsupported share network: "${String(network)}"`);
  }

  const streamId = String(params.streamId).trim();
  if (!isValidU64Id(streamId)) {
    throw new Error(`Invalid stream id for share link: "${streamId}"`);
  }

  const rawContract = (params.contractId ?? APP_CONTRACT_ID).trim().toUpperCase();
  if (rawContract) {
    const hint = rawContract.slice(0, 6);
    if (CONTRACT_HINT_RE.test(hint)) {
      return `${network}-${streamId}-${hint}`;
    }
  }

  return `${network}-${streamId}`;
}

/**
 * Decodes and validates a public stream share reference.
 * Returns `null` for any malformed, unsupported-network, or out-of-range input.
 */
export function decodePublicStreamRef(
  ref: string
): PublicStreamShareRef | null {
  if (typeof ref !== "string") return null;
  const trimmed = ref.trim();
  if (!trimmed || trimmed !== ref) return null;

  const parts = trimmed.split("-");
  if (parts.length !== 2 && parts.length !== 3) return null;

  const [networkPart, idPart, contractPart] = parts;
  if (networkPart !== "testnet" && networkPart !== "public") return null;
  if (!isValidU64Id(idPart)) return null;

  if (contractPart !== undefined) {
    if (!CONTRACT_HINT_RE.test(contractPart)) return null;
    return {
      network: networkPart,
      streamId: idPart,
      contractHint: contractPart,
    };
  }

  return {
    network: networkPart,
    streamId: idPart,
  };
}

/**
 * Checks whether a decoded share reference matches the current deployment's
 * configured network and (if present) contract prefix.
 */
export function checkPublicShareTarget(
  decoded: PublicStreamShareRef,
  appNetwork: PublicStreamNetwork = APP_NETWORK_LABEL,
  appContractId: string = APP_CONTRACT_ID
):
  | { ok: true }
  | {
      ok: false;
      reason: "wrong-network" | "wrong-contract";
      linkNetwork: PublicStreamNetwork;
      appNetwork: PublicStreamNetwork;
    } {
  if (decoded.network !== appNetwork) {
    return {
      ok: false,
      reason: "wrong-network",
      linkNetwork: decoded.network,
      appNetwork,
    };
  }
  const normalizedContract = appContractId.trim().toUpperCase();
  if (
    decoded.contractHint &&
    normalizedContract &&
    !normalizedContract.startsWith(decoded.contractHint)
  ) {
    return {
      ok: false,
      reason: "wrong-contract",
      linkNetwork: decoded.network,
      appNetwork,
    };
  }
  return { ok: true };
}

export interface PublicStreamMetadata {
  title: string;
  description: string;
  openGraph: {
    title: string;
    description: string;
    type: "website";
  };
  twitter: {
    card: "summary";
    title: string;
    description: string;
  };
}

/**
 * Generates privacy-safe link-preview metadata without making any RPC calls.
 * Deliberately omits amounts, balances, and participant addresses.
 */
export function buildPublicStreamMetadata(ref: string): PublicStreamMetadata {
  const decoded = decodePublicStreamRef(ref);
  if (!decoded) {
    const title = "StreamPay — Shared Stream";
    const description =
      "Read-only view for a shared payment stream on the Stellar network.";
    return {
      title,
      description,
      openGraph: { title, description, type: "website" },
      twitter: { card: "summary", title, description },
    };
  }

  const netName = networkDisplayName(decoded.network);
  const title = `StreamPay — Read-only Stream #${decoded.streamId} (${netName})`;
  const description = `View live read-only status and schedule for Stream #${decoded.streamId} on Stellar ${netName} without connecting a wallet.`;
  return {
    title,
    description,
    openGraph: { title, description, type: "website" },
    twitter: { card: "summary", title, description },
  };
}

export interface PublicStreamMetrics {
  deposit: bigint;
  streamed: bigint;
  claimed: bigint;
  remaining: bigint;
  unclaimed: bigint;
  durationSeconds: number;
  /** Progress in integer percentage 0..100 (exact BigInt division). */
  progressPercent: number;
  /** Exact rate per day in smallest token units (deposit * 86400 / duration). */
  ratePerDayUnits: bigint;
  /** Exact rate per second in smallest token units (deposit / duration). */
  ratePerSecondUnits: bigint;
  isTerminal: boolean;
}

export function isTerminalStreamStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return (
    normalized === "completed" ||
    normalized === "cancelled" ||
    normalized === "canceled" ||
    normalized === "archived"
  );
}

/**
 * Computes exact BigInt stream metrics for the public read-only view.
 * Handles arbitrarily large deposits and long durations without float
 * precision loss.
 */
export function computePublicStreamMetrics(
  stream: StreamView,
  nowSeconds: number,
  availableOverride?: bigint | null
): PublicStreamMetrics {
  const deposit = BigInt(stream.deposit);
  const claimed = BigInt(stream.withdrawn);
  const isTerminal = isTerminalStreamStatus(stream.status);
  const durationSeconds = Math.max(0, stream.endTime - stream.startTime);

  let streamed: bigint;
  if (stream.status.trim().toLowerCase() === "completed") {
    streamed = deposit;
  } else if (
    stream.status.trim().toLowerCase() === "cancelled" ||
    stream.status.trim().toLowerCase() === "canceled"
  ) {
    // On cancel, the contract settles everything accrued to the recipient,
    // so `withdrawn` is the final settled/streamed amount.
    streamed = claimed;
  } else if (availableOverride != null && availableOverride >= 0n) {
    const fromAvailable = claimed + availableOverride;
    streamed = fromAvailable > deposit ? deposit : fromAvailable;
  } else {
    streamed = computeAccruedAt(
      deposit,
      stream.startTime,
      stream.endTime,
      BigInt(nowSeconds)
    );
  }

  const unclaimed =
    isTerminal || streamed <= claimed ? 0n : streamed - claimed;
  const remaining =
    stream.status.trim().toLowerCase() === "cancelled" ||
    stream.status.trim().toLowerCase() === "canceled"
      ? 0n
      : deposit > streamed
        ? deposit - streamed
        : 0n;

  const progressPercent =
    deposit > 0n
      ? Number((streamed * 100n) / deposit)
      : 0;

  const durationBig = BigInt(Math.max(1, durationSeconds));
  const ratePerSecondUnits = deposit / durationBig;
  const ratePerDayUnits = (deposit * 86_400n) / durationBig;

  return {
    deposit,
    streamed,
    claimed,
    remaining,
    unclaimed,
    durationSeconds,
    progressPercent: Math.max(0, Math.min(100, progressPercent)),
    ratePerDayUnits,
    ratePerSecondUnits,
    isTerminal,
  };
}

/** Truncates a 56-character Stellar address (`G…` or `C…`) for compact display. */
export function truncateAddress(address: string, head = 6, tail = 6): string {
  if (!address) return "";
  if (address.length <= head + tail + 1) return address;
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}
