/**
 * HMAC-signed, expiring download links for scheduled reports (issue #872).
 *
 * Reuses `computeHmacSha256` from `webhooks/hmac.ts` and `keyIdFor` /
 * overlap-window semantics from `secrets/rotation.ts`.
 *
 * Signature covers:
 *   `streampay-report-link:v1:${reportId}:${expiresAtSec}:${keyId}`
 * binding the link to one report id, one expiry timestamp, and one signing key.
 */

import { timingSafeEqual } from "node:crypto";
import { computeHmacSha256 } from "../webhooks/hmac.js";
import { DEFAULT_ROTATION_POLICY, keyIdFor } from "../secrets/rotation.js";
import {
  DEFAULT_LINK_SKEW_SECONDS,
  MAX_LINK_TTL_SECONDS,
  REPORT_ID_PATTERN,
  type LinkVerificationResult,
  type SignedReportLink,
} from "./types.js";

const LINK_SIGNATURE_DOMAIN = "streampay-report-link:v1";
const KEY_ID_PATTERN = /^[0-9a-f]{16}$/;
const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface SigningKeyVersion {
  secret: string;
  keyId: string;
  retireAtMs: number | null;
}

/**
 * Manages the active signing key and an optional previous key during its
 * rotation overlap window, mirroring `SecretRotationManager` in
 * `indexer/src/secrets/rotation.ts`.
 */
export class ReportLinkKeyring {
  private currentKey: SigningKeyVersion;
  private previousKey: SigningKeyVersion | null = null;
  private readonly overlapMs: number;

  constructor(options: {
    currentSecret: string;
    previousSecret?: string | null;
    previousRetireAtMs?: number | null;
    overlapMs?: number;
  }) {
    if (!options.currentSecret) {
      throw new Error("currentSecret is required");
    }
    this.overlapMs = options.overlapMs ?? DEFAULT_ROTATION_POLICY.overlapMs;
    this.currentKey = {
      secret: options.currentSecret,
      keyId: keyIdFor(options.currentSecret),
      retireAtMs: null,
    };
    if (options.previousSecret && options.previousSecret !== options.currentSecret) {
      this.previousKey = {
        secret: options.previousSecret,
        keyId: keyIdFor(options.previousSecret),
        retireAtMs: options.previousRetireAtMs ?? null,
      };
    }
  }

  current(): SigningKeyVersion {
    return this.currentKey;
  }

  previous(): SigningKeyVersion | null {
    return this.previousKey;
  }

  /**
   * Promote a new signing secret while keeping the previous secret valid for
   * `overlapMs` so outstanding links remain downloadable during rotation.
   */
  rotate(nextSecret: string, atMs: number = Date.now()): {
    keyId: string;
    previousKeyId: string;
    previousRetireAtMs: number;
  } {
    if (!nextSecret || nextSecret === this.currentKey.secret) {
      throw new Error("nextSecret must be a non-empty secret different from the current secret");
    }
    const previousRetireAtMs = atMs + this.overlapMs;
    const previousKeyId = this.currentKey.keyId;
    this.previousKey = {
      secret: this.currentKey.secret,
      keyId: previousKeyId,
      retireAtMs: previousRetireAtMs,
    };
    this.currentKey = {
      secret: nextSecret,
      keyId: keyIdFor(nextSecret),
      retireAtMs: null,
    };
    return {
      keyId: this.currentKey.keyId,
      previousKeyId,
      previousRetireAtMs,
    };
  }

  /** Explicitly retire the previous key once its overlap window has elapsed. */
  retireExpired(atMs: number = Date.now()): boolean {
    if (!this.previousKey || this.previousKey.retireAtMs === null) return false;
    if (atMs < this.previousKey.retireAtMs) return false;
    this.previousKey = null;
    return true;
  }

  /**
   * Keys accepted for verification at `atMs`: always the current key, plus the
   * previous key strictly while `atMs < previous.retireAtMs`.
   */
  acceptedKeys(atMs: number = Date.now()): SigningKeyVersion[] {
    const keys: SigningKeyVersion[] = [this.currentKey];
    if (
      this.previousKey &&
      this.previousKey.retireAtMs !== null &&
      atMs < this.previousKey.retireAtMs
    ) {
      keys.push(this.previousKey);
    }
    return keys;
  }
}

export function canonicalLinkMessage(reportId: string, expiresAtSec: number, keyId: string): string {
  return `${LINK_SIGNATURE_DOMAIN}:${reportId}:${expiresAtSec}:${keyId}`;
}

export function signReportLink(params: {
  baseUrl: string;
  reportId: string;
  ttlSeconds: number;
  keyring: ReportLinkKeyring;
  nowMs?: number;
}): SignedReportLink {
  if (!REPORT_ID_PATTERN.test(params.reportId)) {
    throw new Error(`invalid reportId: ${params.reportId}`);
  }
  if (!Number.isInteger(params.ttlSeconds) || params.ttlSeconds < 1 || params.ttlSeconds > MAX_LINK_TTL_SECONDS) {
    throw new Error(`ttlSeconds must be an integer between 1 and ${MAX_LINK_TTL_SECONDS}`);
  }

  const nowMs = params.nowMs ?? Date.now();
  const expiresAtSec = Math.floor(nowMs / 1000) + params.ttlSeconds;
  const active = params.keyring.current();
  const message = canonicalLinkMessage(params.reportId, expiresAtSec, active.keyId);
  const signature = computeHmacSha256(active.secret, message);

  const normalizedBase = params.baseUrl.replace(/\/+$/, "");
  const query = new URLSearchParams({
    exp: String(expiresAtSec),
    kid: active.keyId,
    sig: signature,
  });
  const url = `${normalizedBase}/api/reports/${params.reportId}/download?${query.toString()}`;

  return {
    url,
    reportId: params.reportId,
    expiresAtSec,
    keyId: active.keyId,
    signature,
  };
}

/**
 * Verifies a signed download link.
 *
 * Clock skew rule:
 * - A link is valid iff `nowSec < expiresAtSec + skewSeconds`.
 * - With `skewSeconds = 0` (strict), `nowSec === expiresAtSec` is rejected.
 * - With `skewSeconds = 30` (default), `nowSec === expiresAtSec + 29` is
 *   accepted and `nowSec === expiresAtSec + 30` is rejected.
 *
 * Uses constant-time comparison (`timingSafeEqual`) on decoded 32-byte digests.
 */
export function verifyReportLink(params: {
  reportId: string;
  exp: unknown;
  kid: unknown;
  sig: unknown;
  keyring: ReportLinkKeyring;
  nowMs?: number;
  skewSeconds?: number;
}): LinkVerificationResult {
  const { reportId, exp, kid, sig, keyring } = params;
  const nowMs = params.nowMs ?? Date.now();
  const skewSeconds = params.skewSeconds ?? DEFAULT_LINK_SKEW_SECONDS;

  if (typeof reportId !== "string" || !REPORT_ID_PATTERN.test(reportId)) {
    return { valid: false, internalReason: "malformed_report_id" };
  }
  if (typeof exp !== "string" || !/^\d+$/.test(exp)) {
    return { valid: false, internalReason: "malformed_exp" };
  }
  const expiresAtSec = Number(exp);
  if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= 0) {
    return { valid: false, internalReason: "invalid_exp" };
  }
  if (typeof kid !== "string" || !KEY_ID_PATTERN.test(kid)) {
    return { valid: false, internalReason: "malformed_kid" };
  }
  if (typeof sig !== "string" || !HEX_SHA256_PATTERN.test(sig)) {
    return { valid: false, internalReason: "malformed_sig" };
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (nowSec >= expiresAtSec + skewSeconds) {
    return { valid: false, internalReason: "expired" };
  }

  const providedSigBuf = Buffer.from(sig, "hex");
  const providedKidBuf = Buffer.from(kid, "utf8");
  const message = canonicalLinkMessage(reportId, expiresAtSec, kid);

  let matched = false;
  for (const key of keyring.acceptedKeys(nowMs)) {
    const keyIdBuf = Buffer.from(key.keyId, "utf8");
    const kidMatches =
      keyIdBuf.length === providedKidBuf.length && timingSafeEqual(keyIdBuf, providedKidBuf);
    const expectedSigBuf = Buffer.from(computeHmacSha256(key.secret, message), "hex");
    const sigMatches =
      expectedSigBuf.length === providedSigBuf.length && timingSafeEqual(expectedSigBuf, providedSigBuf);
    if (kidMatches && sigMatches) {
      matched = true;
    }
  }

  if (!matched) {
    return { valid: false, internalReason: "signature_or_key_mismatch" };
  }
  return { valid: true };
}
