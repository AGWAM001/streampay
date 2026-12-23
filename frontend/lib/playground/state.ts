/**
 * Shareable URL state for the playground (#822).
 *
 * Only public call data goes into the URL: contract kind, method name,
 * sanitized argument values, and optional public contract/source addresses.
 * Secret seeds, private keys, mnemonics, and password-like fields are removed
 * before encoding, so a copied link cannot leak a key.
 */
import type { TxValue } from "../tx-builder/values.ts";

export type PlaygroundContract = "core" | "admin";

export interface PlaygroundUrlState {
  contract: PlaygroundContract;
  method: string;
  args: Record<string, TxValue>;
  contractId?: string;
  source?: string;
}

const SECRET_FIELD = /(secret|seed|private|mnemonic|password|passphrase|signing_key|spending_key)/i;
const SECRET_VALUE_TEST = /\bS[A-Z2-7]{55}\b/;
const SECRET_VALUE_ALL = /\bS[A-Z2-7]{55}\b/g;

function sanitizeString(value: string): string {
  return value.replace(SECRET_VALUE_ALL, "");
}

export function sanitizePlaygroundValue(value: unknown): TxValue | undefined {
  if (value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return sanitizeString(value);
  if (Array.isArray(value)) {
    return value
      .map((entry) => sanitizePlaygroundValue(entry))
      .filter((entry): entry is TxValue => entry !== undefined);
  }
  if (typeof value === "object") {
    const output: Record<string, TxValue> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELD.test(key)) continue;
      const sanitized = sanitizePlaygroundValue(entry);
      if (sanitized !== undefined) output[key] = sanitized;
    }
    return output;
  }
  return undefined;
}

export function sanitizePlaygroundArgs(args: Record<string, TxValue>): Record<string, TxValue> {
  const sanitized = sanitizePlaygroundValue(args);
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) return {};
  return sanitized as Record<string, TxValue>;
}

function encodeBase64Url(text: string): string {
  if (typeof Buffer !== "undefined") return Buffer.from(text, "utf8").toString("base64url");
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(text: string): string {
  if (typeof Buffer !== "undefined") return Buffer.from(text, "base64url").toString("utf8");
  const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  return new TextDecoder().decode(Uint8Array.from(atob(padded), (char) => char.charCodeAt(0)));
}

function safePublicString(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || SECRET_VALUE_TEST.test(trimmed)) return undefined;
  if (SECRET_FIELD.test(trimmed)) return undefined;
  return trimmed;
}

export function encodePlaygroundState(state: PlaygroundUrlState): string {
  const params = new URLSearchParams();
  params.set("contract", state.contract === "admin" ? "admin" : "core");
  params.set("method", state.method.trim());
  const args = sanitizePlaygroundArgs(state.args);
  if (Object.keys(args).length > 0) {
    params.set("args", encodeBase64Url(JSON.stringify(args)));
  }
  const contractId = safePublicString(state.contractId);
  if (contractId) params.set("contract_id", contractId);
  const source = safePublicString(state.source);
  if (source) params.set("source", source);
  return params.toString();
}

export function decodePlaygroundState(input: string | URLSearchParams): PlaygroundUrlState | null {
  let params: URLSearchParams;
  if (typeof input === "string") {
    const query = input.includes("?") ? input.slice(input.indexOf("?") + 1) : input;
    params = new URLSearchParams(query);
  } else {
    params = new URLSearchParams(input);
  }
  const contract = params.get("contract") === "admin" ? "admin" : params.get("contract") === "core" ? "core" : null;
  const method = (params.get("method") ?? "").trim();
  if (!contract || !method) return null;
  let args: Record<string, TxValue> = {};
  const encodedArgs = params.get("args");
  if (encodedArgs) {
    try {
      const parsed = JSON.parse(decodeBase64Url(encodedArgs)) as unknown;
      const sanitized = sanitizePlaygroundValue(parsed);
      if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
        args = sanitized as Record<string, TxValue>;
      }
    } catch {
      return null;
    }
  }
  const contractId = safePublicString(params.get("contract_id") ?? undefined);
  const source = safePublicString(params.get("source") ?? undefined);
  return {
    contract,
    method,
    args,
    ...(contractId ? { contractId } : {}),
    ...(source ? { source } : {}),
  };
}

export function playgroundShareUrl(state: PlaygroundUrlState): string {
  return `/playground?${encodePlaygroundState(state)}`;
}
