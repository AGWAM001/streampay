import {
  verifySignatureChallenge,
  issueAuthSessionToken,
  verifyAuthSessionToken,
} from "./challenge.ts";
import type { AuditActorProofType, AuditSource } from "./types.ts";

export interface NotificationAuthResult {
  valid: boolean;
  reason?: string;
  actorProofType: AuditActorProofType;
  authToken?: string;
}

/**
 * Derives the audit source server-side from browser-enforced Fetch Metadata
 * headers (`Sec-Fetch-Site` / `Sec-Fetch-Mode`), never trusting caller-supplied
 * body fields or custom headers.
 */
export function resolveAuditSource(req: Request): AuditSource {
  const secFetchSite = req.headers.get("sec-fetch-site")?.toLowerCase();
  const secFetchMode = req.headers.get("sec-fetch-mode")?.toLowerCase();
  if (
    secFetchSite === "same-origin" &&
    (secFetchMode === "cors" || secFetchMode === "same-origin")
  ) {
    return "UI";
  }
  return "API";
}

function extractChallengeFromHeaders(req: Request): string | undefined {
  const b64 = req.headers.get("x-challenge-b64");
  if (b64) {
    try {
      return Buffer.from(b64, "base64").toString("utf8");
    } catch {
      return undefined;
    }
  }
  return req.headers.get("x-challenge-text") ?? undefined;
}

/**
 * Authenticates a notification request for `expectedAddress` using either:
 * 1. An HMAC-signed Bearer session token (issued after challenge verification), or
 * 2. A fresh ed25519 signature challenge (`challengeText` + `signature`).
 */
export function authenticateNotificationRequest(
  req: Request,
  expectedAddress: string,
  body?: { challengeText?: string; signature?: string }
): NotificationAuthResult {
  const authHeader = req.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : req.headers.get("x-notification-token")?.trim();

  if (bearerToken) {
    const tokenResult = verifyAuthSessionToken(bearerToken, expectedAddress);
    if (!tokenResult.valid) {
      return {
        valid: false,
        reason: tokenResult.reason,
        actorProofType: "none",
      };
    }
    return {
      valid: true,
      actorProofType: "signature_challenge",
      authToken: bearerToken,
    };
  }

  const challengeText = body?.challengeText ?? extractChallengeFromHeaders(req);
  const signature = body?.signature ?? req.headers.get("x-signature") ?? undefined;

  if (!challengeText || !signature) {
    return {
      valid: false,
      reason: "Missing authentication credentials (signature challenge or session token).",
      actorProofType: "none",
    };
  }

  const verification = verifySignatureChallenge(challengeText, signature, expectedAddress);
  if (!verification.valid) {
    return {
      valid: false,
      reason: verification.reason,
      actorProofType: "none",
    };
  }

  let authToken: string | undefined;
  try {
    authToken = issueAuthSessionToken(expectedAddress);
  } catch {
    // Session tokens fail closed when NOTIFICATION_AUTH_SECRET is not configured,
    // while single-use signature challenge auth still succeeds.
    authToken = undefined;
  }

  return {
    valid: true,
    actorProofType: "signature_challenge",
    authToken,
  };
}
