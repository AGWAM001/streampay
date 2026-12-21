import type { StreamArgs } from "./stream-types.ts";

export const STREAM_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STREAM_DRAFT_VERSION = 1;
const NETWORK_LABEL =
  process.env.NEXT_PUBLIC_NETWORK === "PUBLIC" ? "public" : "testnet";

export type StreamDraftAsset = "native" | "contract";

export interface StreamCreationDraft {
  version: 1;
  savedAt: number;
  asset: StreamDraftAsset;
  args: StreamArgs;
}

export function streamDraftStorageKey(
  address: string,
  network = NETWORK_LABEL
): string {
  return `streampay:${network}:${address}:streamCreationDraft`;
}

function isStreamCreationDraft(value: unknown, now: number): value is StreamCreationDraft {
  if (!value || typeof value !== "object") return false;
  const draft = value as Partial<StreamCreationDraft>;
  if (
    draft.version !== STREAM_DRAFT_VERSION ||
    typeof draft.savedAt !== "number" ||
    !Number.isFinite(draft.savedAt) ||
    now - draft.savedAt < 0 ||
    now - draft.savedAt > STREAM_DRAFT_TTL_MS ||
    (draft.asset !== "native" && draft.asset !== "contract") ||
    !draft.args ||
    typeof draft.args !== "object"
  ) {
    return false;
  }
  const { token, recipient, deposit, days, cancelable } = draft.args;
  return (
    typeof token === "string" &&
    typeof recipient === "string" &&
    typeof deposit === "string" &&
    typeof days === "string" &&
    typeof cancelable === "boolean"
  );
}

/** Returns null for unavailable, corrupt, expired, or incompatible drafts. */
export function loadStreamCreationDraft(
  address: string,
  now = Date.now(),
  network = NETWORK_LABEL
): StreamCreationDraft | null {
  if (typeof window === "undefined" || !address) return null;
  const key = streamDraftStorageKey(address, network);
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (isStreamCreationDraft(parsed, now)) return parsed;
    window.localStorage.removeItem(key);
  } catch {
    // Storage is a convenience; the form remains usable when it is unavailable.
  }
  return null;
}

/** Stores only editable form values; no transaction or signing data is retained. */
export function saveStreamCreationDraft(
  address: string,
  asset: StreamDraftAsset,
  args: StreamArgs,
  now = Date.now(),
  network = NETWORK_LABEL
): void {
  if (typeof window === "undefined" || !address) return;
  const draft: StreamCreationDraft = {
    version: STREAM_DRAFT_VERSION,
    savedAt: now,
    asset,
    args: {
      token: args.token,
      recipient: args.recipient,
      deposit: args.deposit,
      days: args.days,
      cancelable: args.cancelable,
    },
  };
  try {
    window.localStorage.setItem(
      streamDraftStorageKey(address, network),
      JSON.stringify(draft)
    );
  } catch {
    // Keep creation usable when storage is disabled or full.
  }
}

export function clearStreamCreationDraft(
  address: string,
  network = NETWORK_LABEL
): void {
  if (typeof window === "undefined" || !address) return;
  try {
    window.localStorage.removeItem(streamDraftStorageKey(address, network));
  } catch {
    // Keep creation usable when storage is unavailable.
  }
}
