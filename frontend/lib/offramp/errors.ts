export type OfframpSurface = "sep1" | "sep24_info" | "sep24_interactive" | "sep24_transaction";

export type OfframpParseErrorCode =
  | "INVALID_TOML"
  | "INVALID_PAYLOAD"
  | "MISSING_REQUIRED_FIELD"
  | "INVALID_FIELD_TYPE"
  | "NON_HTTPS_URL";

/**
 * Typed error thrown by SEP-1 and SEP-24 parsers on malformed or unsafe anchor payloads.
 */
export class OfframpParseError extends Error {
  readonly code: OfframpParseErrorCode;
  readonly surface: OfframpSurface;
  readonly field?: string;

  constructor(
    code: OfframpParseErrorCode,
    surface: OfframpSurface,
    message: string,
    field?: string
  ) {
    super(message);
    this.name = "OfframpParseError";
    this.code = code;
    this.surface = surface;
    this.field = field;
  }
}

/**
 * Validates that a URL string is a well-formed HTTPS URL.
 */
export function assertHttpsUrl(
  value: unknown,
  surface: OfframpSurface,
  field: string
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new OfframpParseError(
      "INVALID_FIELD_TYPE",
      surface,
      `Expected non-empty URL string for "${field}"`,
      field
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new OfframpParseError(
      "INVALID_FIELD_TYPE",
      surface,
      `Invalid URL for "${field}"`,
      field
    );
  }
  if (parsed.protocol !== "https:") {
    throw new OfframpParseError(
      "NON_HTTPS_URL",
      surface,
      `Expected HTTPS URL for "${field}", received "${parsed.protocol}"`,
      field
    );
  }
  return value;
}
