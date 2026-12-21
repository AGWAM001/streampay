/**
 * Environment configuration and startup validation for scheduled reports (#872).
 *
 * Feature is off by default (`REPORT_ENABLED` unset/0/false). When disabled,
 * nothing is required or validated so existing deployments boot unchanged.
 * When enabled, every setting is validated fail-fast with explicit errors.
 */

import { DEFAULT_ROTATION_POLICY } from "../secrets/rotation.js";
import { MIN_OVERLAP_MS } from "../secrets/config.js";
import {
  DEFAULT_LINK_SKEW_SECONDS,
  DEFAULT_LINK_TTL_SECONDS,
  DEFAULT_REPORT_MAX_BUCKETS,
  DEFAULT_REPORT_MAX_BYTES,
  DEFAULT_REPORT_MAX_FILES,
  DEFAULT_REPORT_PERIOD_MS,
  DEFAULT_REPORT_STORAGE_DIR,
  DEFAULT_REPORT_TICK_MS,
  MAX_LINK_SKEW_SECONDS,
  MAX_LINK_TTL_SECONDS,
  MIN_REPORT_PERIOD_MS,
  MIN_REPORT_TICK_MS,
  MIN_SIGNING_SECRET_LENGTH,
  SCHEDULE_ID_PATTERN,
  type ReportConfig,
} from "./types.js";

function isEnabled(raw: string | undefined): boolean {
  const normalized = (raw ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function parseIntInRange(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max?: number
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be an integer`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    const range = max !== undefined ? `between ${min} and ${max}` : `at least ${min}`;
    throw new Error(`${name} must be an integer ${range}`);
  }
  return value;
}

function parseTimestampMs(raw: string, name: string): number {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw new Error(`${name} must be a valid ISO-8601 timestamp or positive epoch milliseconds`);
    }
    return num;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`${name} must be a valid ISO-8601 timestamp or positive epoch milliseconds`);
  }
  return parsed;
}

function parseBaseUrl(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    throw new Error("REPORT_BASE_URL is required when REPORT_ENABLED=1");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("REPORT_BASE_URL must be a valid http or https URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("REPORT_BASE_URL must use http or https");
  }
  return trimmed.replace(/\/+$/, "");
}

/**
 * Loads and validates scheduled report configuration from the environment.
 * Returns `null` when the feature is disabled (the default).
 */
export function loadReportConfig(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now()
): ReportConfig | null {
  if (!isEnabled(env.REPORT_ENABLED)) {
    return null;
  }

  const baseUrl = parseBaseUrl(env.REPORT_BASE_URL);

  const signingSecret = (env.REPORT_SIGNING_SECRET ?? "").trim();
  if (signingSecret.length < MIN_SIGNING_SECRET_LENGTH) {
    throw new Error(
      `REPORT_SIGNING_SECRET is required when REPORT_ENABLED=1 and must be at least ${MIN_SIGNING_SECRET_LENGTH} characters`
    );
  }

  const rotationOverlapMs = parseIntInRange(
    env,
    "REPORT_SIGNING_ROTATION_OVERLAP_MS",
    DEFAULT_ROTATION_POLICY.overlapMs,
    MIN_OVERLAP_MS
  );

  const rawPrevSecret = (env.REPORT_SIGNING_PREVIOUS_SECRET ?? "").trim();
  const previousSigningSecret = rawPrevSecret === "" ? null : rawPrevSecret;
  if (previousSigningSecret !== null && previousSigningSecret.length < MIN_SIGNING_SECRET_LENGTH) {
    throw new Error(
      `REPORT_SIGNING_PREVIOUS_SECRET must be at least ${MIN_SIGNING_SECRET_LENGTH} characters when set`
    );
  }

  const rawRetireAt = (env.REPORT_SIGNING_PREVIOUS_RETIRE_AT ?? "").trim();
  let previousRetireAtMs: number | null = null;
  if (previousSigningSecret !== null) {
    // When REPORT_SIGNING_PREVIOUS_RETIRE_AT is omitted, default to
    // bootTime + REPORT_SIGNING_ROTATION_OVERLAP_MS. Operators rotating across
    // restarts should set REPORT_SIGNING_PREVIOUS_RETIRE_AT explicitly so the
    // overlap window does not restart on process reboot.
    previousRetireAtMs =
      rawRetireAt !== ""
        ? parseTimestampMs(rawRetireAt, "REPORT_SIGNING_PREVIOUS_RETIRE_AT")
        : nowMs + rotationOverlapMs;
  } else if (rawRetireAt !== "") {
    // Validate format even if previous secret is unset so typos fail fast.
    parseTimestampMs(rawRetireAt, "REPORT_SIGNING_PREVIOUS_RETIRE_AT");
  }

  const scheduleId = (env.REPORT_SCHEDULE_ID ?? "default").trim();
  if (!SCHEDULE_ID_PATTERN.test(scheduleId)) {
    throw new Error("REPORT_SCHEDULE_ID must match ^[a-zA-Z0-9._-]{1,64}$");
  }

  const periodMs = parseIntInRange(
    env,
    "REPORT_PERIOD_MS",
    DEFAULT_REPORT_PERIOD_MS,
    MIN_REPORT_PERIOD_MS
  );
  const tickMs = parseIntInRange(
    env,
    "REPORT_TICK_MS",
    DEFAULT_REPORT_TICK_MS,
    MIN_REPORT_TICK_MS
  );

  // Values above MAX_LINK_TTL_SECONDS are rejected at startup rather than
  // silently clamped, matching the fail-fast validation style of index.ts.
  const linkTtlSeconds = parseIntInRange(
    env,
    "REPORT_LINK_TTL_SECONDS",
    DEFAULT_LINK_TTL_SECONDS,
    1,
    MAX_LINK_TTL_SECONDS
  );

  const linkSkewSeconds = parseIntInRange(
    env,
    "REPORT_LINK_SKEW_SECONDS",
    DEFAULT_LINK_SKEW_SECONDS,
    0,
    MAX_LINK_SKEW_SECONDS
  );

  const storageDir = (env.REPORT_STORAGE_DIR ?? DEFAULT_REPORT_STORAGE_DIR).trim();
  if (!storageDir) {
    throw new Error("REPORT_STORAGE_DIR must be a non-empty path");
  }

  const maxFiles = parseIntInRange(env, "REPORT_MAX_FILES", DEFAULT_REPORT_MAX_FILES, 1);
  const maxBytes = parseIntInRange(env, "REPORT_MAX_BYTES", DEFAULT_REPORT_MAX_BYTES, 1024);
  const maxBuckets = parseIntInRange(env, "REPORT_MAX_BUCKETS", DEFAULT_REPORT_MAX_BUCKETS, 1);

  return {
    enabled: true,
    scheduleId,
    periodMs,
    tickMs,
    baseUrl,
    signingSecret,
    previousSigningSecret,
    previousRetireAtMs,
    rotationOverlapMs,
    linkTtlSeconds,
    linkSkewSeconds,
    storageDir,
    maxFiles,
    maxBytes,
    maxBuckets,
  };
}
