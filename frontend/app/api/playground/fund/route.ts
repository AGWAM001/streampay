/**
 * Rate-limited Testnet Friendbot proxy for the docs playground (#822).
 *
 * POST { address: "G..." } -> funds the ephemeral Testnet account.
 * Mainnet/PUBLIC config and non-testnet RPC hosts are refused. Requests that
 * carry secret-like fields are rejected and never logged.
 */
import { Networks } from "@stellar/stellar-sdk";
import {
  FRIENDBOT_URL,
  assessTestnetFunding,
  clientKeyFromHeaders,
  isValidFundingAddress,
  playgroundFundingLimiter,
} from "../../../../lib/playground/funding.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SECRET_FIELD = /(secret|seed|private|mnemonic|keypair)/i;

function errorResponse(error: string, status: number, headers?: Record<string, string>): Response {
  return Response.json(
    { ok: false, error },
    { status, headers: headers ?? { "Cache-Control": "no-store" } },
  );
}

export async function POST(request: Request): Promise<Response> {
  const networkLabel = process.env.NEXT_PUBLIC_NETWORK === "PUBLIC" ? "public" : "testnet";
  const rpcUrl = process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
  const passphrase = process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE || Networks.TESTNET;
  const guard = assessTestnetFunding(networkLabel, rpcUrl, passphrase);
  if (!guard.safe) {
    return errorResponse(guard.reason ?? "Testnet funding is disabled.", 403);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Request body must be JSON.", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return errorResponse("Request body must be a JSON object.", 400);
  }
  const fields = Object.keys(body as Record<string, unknown>);
  if (fields.some((field) => SECRET_FIELD.test(field))) {
    return errorResponse("Request must not include secret keys or seeds.", 400);
  }
  const address = (body as { address?: unknown }).address;
  if (typeof address !== "string" || !isValidFundingAddress(address.trim())) {
    return errorResponse("address must be a valid Testnet G... account address.", 400);
  }
  const cleanAddress = address.trim();

  const key = `${clientKeyFromHeaders(request.headers)}:${cleanAddress}`;
  const decision = playgroundFundingLimiter.check(key);
  if (!decision.allowed) {
    return errorResponse("Too many funding requests. Try again later.", 429, {
      "Cache-Control": "no-store",
      "Retry-After": String(decision.retryAfterSeconds),
      "X-RateLimit-Limit": String(decision.limit),
      "X-RateLimit-Remaining": "0",
    });
  }

  try {
    const response = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(cleanAddress)}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) {
      return errorResponse(`Friendbot funding failed (${response.status}).`, 502);
    }
    let hash: string | undefined;
    try {
      const payload = (await response.json()) as { hash?: unknown };
      if (typeof payload.hash === "string") hash = payload.hash;
    } catch {
      hash = undefined;
    }
    return Response.json(
      {
        ok: true,
        funded: true,
        address: cleanAddress,
        network: "testnet",
        friendbot: FRIENDBOT_URL,
        ...(hash ? { hash } : {}),
      },
      {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "X-RateLimit-Limit": String(decision.limit),
          "X-RateLimit-Remaining": String(decision.remaining),
        },
      },
    );
  } catch {
    return errorResponse("Friendbot request failed.", 502);
  }
}
