import { assertHttpsUrl, OfframpParseError } from "./errors.ts";

export interface Sep1Currency {
  code?: string;
  issuer?: string;
  status?: string;
}

export interface Sep1TomlResult {
  version?: string;
  networkPassphrase?: string;
  accounts?: string[];
  transferServer?: string;
  transferServerSep24?: string;
  webAuthEndpoint?: string;
  signingKey?: string;
  currencies: Sep1Currency[];
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if (quote === null && (ch === '"' || ch === "'")) {
      quote = ch;
      continue;
    }
    if (quote === ch) {
      quote = null;
      continue;
    }
    if (quote === null && ch === "#") {
      return line.slice(0, i);
    }
  }
  if (quote !== null) {
    throw new OfframpParseError(
      "INVALID_TOML",
      "sep1",
      "Unterminated string literal in stellar.toml"
    );
  }
  return line;
}

type TomlValue = string | number | boolean | string[];

function parseTomlArray(raw: string): string[] {
  const inner = raw.slice(1, -1).trim();
  if (inner.length === 0) return [];
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote === null && (ch === '"' || ch === "'")) {
      quote = ch;
      current += ch;
      continue;
    }
    if (quote === ch) {
      quote = null;
      current += ch;
      continue;
    }
    if (quote === null && ch === ",") {
      const token = current.trim();
      if (token.length > 0) {
        items.push(String(parseTomlValue(token)));
      }
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote !== null) {
    throw new OfframpParseError("INVALID_TOML", "sep1", "Unterminated string in TOML array");
  }
  const tail = current.trim();
  if (tail.length > 0) {
    items.push(String(parseTomlValue(tail)));
  }
  return items;
}

function parseTomlValue(raw: string): TomlValue {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new OfframpParseError("INVALID_TOML", "sep1", "Empty value in stellar.toml");
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return parseTomlArray(trimmed);
  }
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    if (trimmed.length < 2) {
      throw new OfframpParseError(
        "INVALID_TOML",
        "sep1",
        "Unterminated quoted value in stellar.toml"
      );
    }
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    throw new OfframpParseError(
      "INVALID_TOML",
      "sep1",
      "Unterminated quoted value in stellar.toml"
    );
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (/^[A-Za-z0-9_.:/-]+$/.test(trimmed)) return trimmed;
  throw new OfframpParseError(
    "INVALID_TOML",
    "sep1",
    `Invalid unquoted TOML value: ${trimmed}`
  );
}

/**
 * Parses a SEP-1 `stellar.toml` payload, validating HTTPS endpoints and dropping unknown keys.
 */
export function parseStellarToml(tomlText: string): Sep1TomlResult {
  if (typeof tomlText !== "string") {
    throw new OfframpParseError("INVALID_PAYLOAD", "sep1", "stellar.toml must be a string");
  }

  const root: Record<string, TomlValue> = {};
  const currencies: Sep1Currency[] = [];
  let currentSection: "root" | "currency" | "other" = "root";
  let currentCurrency: Sep1Currency | null = null;

  let pendingKey: string | null = null;
  let pendingArrayLines: string[] = [];

  const assignValue = (key: string, value: TomlValue) => {
    if (currentSection === "root") {
      root[key] = value;
    } else if (currentSection === "currency" && currentCurrency) {
      if (key === "code" && typeof value === "string") currentCurrency.code = value;
      if (key === "issuer" && typeof value === "string") currentCurrency.issuer = value;
      if (key === "status" && typeof value === "string") currentCurrency.status = value;
    }
  };

  const lines = tomlText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = stripTomlComment(rawLine).trim();
    if (line.length === 0) continue;

    if (pendingKey !== null) {
      pendingArrayLines.push(line);
      if (line.endsWith("]")) {
        const value = parseTomlValue(pendingArrayLines.join(" "));
        assignValue(pendingKey, value);
        pendingKey = null;
        pendingArrayLines = [];
      }
      continue;
    }

    if (line.startsWith("[[") && line.endsWith("]]")) {
      const name = line.slice(2, -2).trim();
      if (name === "CURRENCIES") {
        currentSection = "currency";
        currentCurrency = {};
        currencies.push(currentCurrency);
      } else {
        currentSection = "other";
        currentCurrency = null;
      }
      continue;
    }

    if (line.startsWith("[") && line.endsWith("]")) {
      currentSection = "other";
      currentCurrency = null;
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      throw new OfframpParseError(
        "INVALID_TOML",
        "sep1",
        `Malformed line in stellar.toml: ${line}`
      );
    }

    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z0-9_]+$/.test(key)) {
      throw new OfframpParseError("INVALID_TOML", "sep1", `Invalid key "${key}" in stellar.toml`);
    }
    const rawVal = line.slice(eqIdx + 1).trim();
    if (rawVal.startsWith("[") && !rawVal.endsWith("]")) {
      pendingKey = key;
      pendingArrayLines = [rawVal];
      continue;
    }

    const value = parseTomlValue(rawVal);
    assignValue(key, value);
  }

  if (pendingKey !== null) {
    throw new OfframpParseError(
      "INVALID_TOML",
      "sep1",
      `Unterminated multi-line array for "${pendingKey}" in stellar.toml`
    );
  }

  const readOptionalString = (key: string): string | undefined => {
    const val = root[key];
    if (val === undefined) return undefined;
    if (typeof val !== "string") {
      throw new OfframpParseError(
        "INVALID_FIELD_TYPE",
        "sep1",
        `Expected string for "${key}"`,
        key
      );
    }
    return val;
  };

  const transferServer = readOptionalString("TRANSFER_SERVER");
  const transferServerSep24 = readOptionalString("TRANSFER_SERVER_SEP0024");
  const webAuthEndpoint = readOptionalString("WEB_AUTH_ENDPOINT");

  if (transferServer !== undefined) {
    assertHttpsUrl(transferServer, "sep1", "TRANSFER_SERVER");
  }
  if (transferServerSep24 !== undefined) {
    assertHttpsUrl(transferServerSep24, "sep1", "TRANSFER_SERVER_SEP0024");
  }
  if (webAuthEndpoint !== undefined) {
    assertHttpsUrl(webAuthEndpoint, "sep1", "WEB_AUTH_ENDPOINT");
  }

  const accountsVal = root["ACCOUNTS"];
  let accounts: string[] | undefined;
  if (accountsVal !== undefined) {
    if (!Array.isArray(accountsVal)) {
      throw new OfframpParseError("INVALID_FIELD_TYPE", "sep1", 'Expected array for "ACCOUNTS"', "ACCOUNTS");
    }
    accounts = accountsVal;
  }

  return {
    version: readOptionalString("VERSION"),
    networkPassphrase: readOptionalString("NETWORK_PASSPHRASE"),
    ...(accounts ? { accounts } : {}),
    transferServer,
    transferServerSep24,
    webAuthEndpoint,
    signingKey: readOptionalString("SIGNING_KEY"),
    currencies,
  };
}

import { validateUrlSync } from "./ssrf.ts";
import type { AnchorRegistryEntry, DiscoveryResult } from "./types.ts";

export async function discoverSep1(
  entry: AnchorRegistryEntry,
  opts: { fetchImpl?: typeof fetch; maxBytes?: number } = {}
): Promise<DiscoveryResult> {
  const fetchedAt = Date.now();
  const url = `https://${entry.homeDomain}/.well-known/stellar.toml`;
  const check = validateUrlSync(url);
  if (!check.safe) return { state: { status: "ssrf_blocked", reason: check.reason ?? "blocked" }, fetchedAt };
  let text: string;
  try {
    const res = await (opts.fetchImpl ?? fetch)(url);
    if (!res.ok) return { state: { status: "unreachable", reason: `HTTP ${res.status}` }, fetchedAt };
    text = await res.text();
  } catch (e) {
    return { state: { status: "unreachable", reason: e instanceof Error ? e.message : "fetch failed" }, fetchedAt };
  }
  if (text.length > (opts.maxBytes ?? 262144)) return { state: { status: "oversized", reason: "stellar.toml too large" }, fetchedAt };
  let parsed;
  try { parsed = parseStellarToml(text); } catch (e) {
    const code = e instanceof OfframpParseError ? e.code : "";
    return { state: { status: code === "NON_HTTPS_URL" ? "invalid_url" : "malformed_toml", reason: e instanceof Error ? e.message : "parse failed" }, fetchedAt };
  }
  if (!parsed.transferServerSep24) return { state: { status: "missing_sep24", reason: "no TRANSFER_SERVER_SEP0024" }, fetchedAt };
  const currencies = parsed.currencies.map((c) => c.code ?? "").filter(Boolean);
  if (currencies.length === 0) {
    const m = text.match(/^CURRENCIES\s*=\s*\[([^\]]*)\]/m);
    if (m) for (const q of m[1].matchAll(/"([^"]+)"/g)) currencies.push(q[1]);
  }
  return { state: { status: "ok" }, info: { homeDomain: entry.homeDomain, transferServerSep24: parsed.transferServerSep24, webAuthEndpoint: parsed.webAuthEndpoint, signingKey: parsed.signingKey, currencies, raw: {} }, fetchedAt };
}
