/**
 * SEP-1 discovery for SEP-31 cross-border payouts + SEP-38 firm quotes
 * (issue #1013).
 *
 * Fail-closed contract: an anchor that does not publish a SEP-31 transfer
 * server (`TRANSFER_SERVER_SEP0031`, or its legacy alias
 * `DIRECT_PAYMENT_SERVER`) and/or a SEP-38 quote server
 * (`ANCHOR_QUOTE_SERVER`, alias `QUOTE_SERVER`) in its stellar.toml is
 * reported as unsupported. Nothing here fabricates endpoints, currencies,
 * countries, quotes, or statuses, and non-HTTPS endpoints (localhost
 * excepted for development) are refused rather than used.
 */

export type AnchorFetch = typeof globalThis.fetch;

export class AnchorUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnchorUnsupportedError";
  }
}

export class AnchorDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnchorDiscoveryError";
  }
}

export class AnchorHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "AnchorHttpError";
    this.status = status;
  }
}

export interface AnchorCurrency {
  code: string;
  issuer?: string;
  /** SEP-1 status: "live" | "dead" | "test" | "private" (anchor-defined). */
  status?: string;
  /** Declared payout countries (ISO 3166-1 alpha-2), when published. */
  countries: string[];
}

export interface AnchorDiscovery {
  homeDomain: string;
  /** SEP-31 base URL, when published. */
  transferServerSep31?: string;
  /** SEP-38 quote server base URL, when published. */
  quoteServer?: string;
  webAuthEndpoint?: string;
  networkPassphrase?: string;
  /** True when the anchor declares the Stellar test network. */
  isTestnet: boolean;
  orgName?: string;
  supportEmail?: string;
  /** https support page, or a mailto: link built from the support email. */
  supportLink?: string;
  currencies: AnchorCurrency[];
  /** Union of declared payout countries across currencies. */
  countries: string[];
  /** True only when both SEP-31 and SEP-38 endpoints are published. */
  supportsSep31WithQuotes: boolean;
}

const HOSTNAME_RE =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

export function isAllowedAnchorUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return (
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

type TomlValue = string | boolean | string[];

function parseTomlValue(raw: string): TomlValue | undefined {
  const value = raw.trim().replace(/\s+#.*$/, "").trim();
  const quoted = value.match(/^"([^"]*)"$/) ?? value.match(/^'([^']*)'$/);
  if (quoted) return quoted[1];
  if (value === "true") return true;
  if (value === "false") return false;
  if (value.startsWith("[") && value.endsWith("]")) {
    const items = [...value.matchAll(/"([^"]*)"|'([^']*)'/g)].map(
      (m) => m[1] ?? m[2]
    );
    return items;
  }
  return undefined;
}

/**
 * Parses the subset of stellar.toml this flow trusts: top-level endpoint
 * keys (a `[[CURRENCIES]]` block must not override them), the
 * `[DOCUMENTATION]` support fields, and `[[CURRENCIES]]` entries with
 * their declared countries.
 */
export function parseAnchorToml(
  text: string,
  homeDomain: string
): AnchorDiscovery {
  const top: Record<string, TomlValue> = {};
  const documentation: Record<string, TomlValue> = {};
  const currencies: AnchorCurrency[] = [];
  let section: "top" | "documentation" | "currency" | "other" = "top";
  let currency: Record<string, TomlValue> | null = null;

  const flushCurrency = () => {
    if (currency && typeof currency.code === "string" && currency.code) {
      const countries = new Set<string>();
      for (const key of ["countries", "country_codes"]) {
        const list = currency[key];
        if (Array.isArray(list)) {
          for (const c of list) countries.add(c.trim().toUpperCase());
        }
      }
      if (typeof currency.country === "string") {
        countries.add(currency.country.trim().toUpperCase());
      }
      currencies.push({
        code: currency.code.trim(),
        issuer:
          typeof currency.issuer === "string" ? currency.issuer : undefined,
        status:
          typeof currency.status === "string" ? currency.status : undefined,
        countries: [...countries].filter(Boolean),
      });
    }
    currency = null;
  };

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[[")) {
      flushCurrency();
      section = /^\[\[CURRENCIES\]\]/i.test(trimmed) ? "currency" : "other";
      if (section === "currency") currency = {};
      continue;
    }
    if (trimmed.startsWith("[")) {
      flushCurrency();
      section = /^\[DOCUMENTATION\]/i.test(trimmed)
        ? "documentation"
        : "other";
      continue;
    }
    const match = trimmed.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
    if (!match) continue;
    const value = parseTomlValue(match[2]);
    if (value === undefined) continue;
    if (section === "top" && !(match[1] in top)) top[match[1]] = value;
    else if (section === "documentation") documentation[match[1]] = value;
    else if (section === "currency" && currency) currency[match[1]] = value;
  }
  flushCurrency();

  const endpoint = (keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = top[key];
      if (typeof value !== "string" || !value.trim()) continue;
      if (!isAllowedAnchorUrl(value.trim())) {
        throw new AnchorDiscoveryError(
          `stellar.toml ${key} is not an HTTPS URL; refusing to use it.`
        );
      }
      return value.trim().replace(/\/+$/, "");
    }
    return undefined;
  };

  const transferServerSep31 = endpoint([
    "TRANSFER_SERVER_SEP0031",
    "DIRECT_PAYMENT_SERVER",
  ]);
  const quoteServer = endpoint(["ANCHOR_QUOTE_SERVER", "QUOTE_SERVER"]);
  const networkPassphrase =
    typeof top.NETWORK_PASSPHRASE === "string"
      ? top.NETWORK_PASSPHRASE
      : undefined;
  const supportEmail =
    typeof documentation.ORG_SUPPORT_EMAIL === "string"
      ? documentation.ORG_SUPPORT_EMAIL
      : undefined;
  const supportUrlRaw =
    typeof documentation.ORG_SUPPORT_URL === "string"
      ? documentation.ORG_SUPPORT_URL
      : typeof documentation.ORG_URL === "string"
        ? documentation.ORG_URL
        : undefined;
  const supportLink =
    supportUrlRaw && isAllowedAnchorUrl(supportUrlRaw)
      ? supportUrlRaw
      : supportEmail
        ? `mailto:${supportEmail}`
        : undefined;

  const countries = [...new Set(currencies.flatMap((c) => c.countries))];
  return {
    homeDomain,
    transferServerSep31,
    quoteServer,
    webAuthEndpoint: endpoint(["WEB_AUTH_ENDPOINT"]),
    networkPassphrase,
    isTestnet: Boolean(
      networkPassphrase && /test/i.test(networkPassphrase)
    ),
    orgName:
      typeof documentation.ORG_NAME === "string"
        ? documentation.ORG_NAME
        : undefined,
    supportEmail,
    supportLink,
    currencies,
    countries,
    supportsSep31WithQuotes: Boolean(transferServerSep31 && quoteServer),
  };
}

/**
 * Fail-closed support check. Throws `AnchorUnsupportedError` unless the
 * anchor publishes SEP-31 (and SEP-38 when `requireQuote`), lists the
 * requested asset as not-dead, and declares the requested country.
 */
export function assertAnchorSupports(
  discovery: AnchorDiscovery,
  requirements: {
    assetCode?: string;
    countryCode?: string;
    requireQuote?: boolean;
  } = {}
): void {
  if (!discovery.transferServerSep31) {
    throw new AnchorUnsupportedError(
      `Anchor ${discovery.homeDomain} does not publish TRANSFER_SERVER_SEP0031 ` +
        `(or DIRECT_PAYMENT_SERVER) in stellar.toml; SEP-31 payouts are unavailable.`
    );
  }
  if (requirements.requireQuote && !discovery.quoteServer) {
    throw new AnchorUnsupportedError(
      `Anchor ${discovery.homeDomain} does not publish ANCHOR_QUOTE_SERVER ` +
        `in stellar.toml; SEP-38 firm quotes are unavailable.`
    );
  }
  let currency: AnchorCurrency | undefined;
  if (requirements.assetCode) {
    currency = discovery.currencies.find(
      (c) => c.code.toUpperCase() === requirements.assetCode!.toUpperCase()
    );
    if (!currency) {
      throw new AnchorUnsupportedError(
        `Anchor ${discovery.homeDomain} does not list ${requirements.assetCode} ` +
          `in stellar.toml CURRENCIES; refusing to assume support.`
      );
    }
    if (currency.status && currency.status.toLowerCase() === "dead") {
      throw new AnchorUnsupportedError(
        `Anchor ${discovery.homeDomain} marks ${currency.code} as dead; ` +
          `payouts in it are unavailable.`
      );
    }
  }
  if (requirements.countryCode) {
    const country = requirements.countryCode.trim().toUpperCase();
    const declared = currency?.countries.length
      ? currency.countries
      : discovery.countries;
    if (!declared.includes(country)) {
      throw new AnchorUnsupportedError(
        declared.length
          ? `Anchor ${discovery.homeDomain} does not declare payout support for ${country}.`
          : `Anchor ${discovery.homeDomain} declares no payout countries in ` +
              `stellar.toml; refusing to assume support for ${country}.`
      );
    }
  }
}

/** Fetches and parses `https://<homeDomain>/.well-known/stellar.toml`. */
export async function discoverAnchor(
  homeDomain: string,
  fetchFn: AnchorFetch = globalThis.fetch,
  timeoutMs = 10_000
): Promise<AnchorDiscovery> {
  const host = homeDomain.trim().toLowerCase().replace(/\/+$/, "");
  if (host !== "localhost" && !HOSTNAME_RE.test(host)) {
    throw new AnchorUnsupportedError(
      `"${homeDomain}" is not a valid anchor home domain; no discovery was attempted.`
    );
  }
  const scheme = host === "localhost" ? "http" : "https";
  let res: Response;
  try {
    res = await fetchFn(`${scheme}://${host}/.well-known/stellar.toml`, {
      headers: { Accept: "text/plain" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new AnchorDiscoveryError(
      `Network error discovering anchor ${host}: ` +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!res.ok) {
    throw new AnchorHttpError(
      res.status,
      `Anchor ${host} stellar.toml returned HTTP ${res.status}; ` +
        `SEP-31/SEP-38 support is unavailable.`
    );
  }
  return parseAnchorToml(await res.text(), host);
}
