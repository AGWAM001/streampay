import { StrKey } from "@stellar/stellar-sdk";
import { NextResponse } from "next/server";
import { verifySignatureChallenge } from "@/lib/notifications/challenge";
import { defaultClaimThresholdStore } from "@/lib/notifications/claim-thresholds";
import { defaultSubscriptionStore } from "@/lib/notifications/store";
import { isDestinationVerified } from "@/lib/notifications/destination-verify";

function isWalletAddress(address: unknown): address is string {
  return typeof address === "string" && StrKey.isValidEd25519PublicKey(address);
}

function authenticate(body: Record<string, unknown>, address: string): NextResponse | null {
  if (typeof body.challengeText !== "string" || typeof body.signature !== "string") {
    return NextResponse.json({ error: "Wallet signature verification is required." }, { status: 401 });
  }
  const verification = verifySignatureChallenge(body.challengeText, body.signature, address);
  if (!verification.valid) {
    return NextResponse.json(
      { error: `Address verification failed: ${verification.reason}` },
      { status: 401 },
    );
  }
  return null;
}

export async function GET(req: Request) {
  const address = new URL(req.url).searchParams.get("address");
  if (!isWalletAddress(address)) {
    return NextResponse.json({ error: "A valid Stellar account address is required." }, { status: 400 });
  }
  return NextResponse.json({ rules: defaultClaimThresholdStore.list(address) });
}

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const address = body.address;
    if (!isWalletAddress(address)) {
      return NextResponse.json({ error: "A valid Stellar account address is required." }, { status: 400 });
    }
    const authError = authenticate(body, address);
    if (authError) return authError;

    if (typeof body.asset !== "string" || !StrKey.isValidContract(body.asset)) {
      return NextResponse.json({ error: "asset must be a valid Stellar token contract address." }, { status: 400 });
    }
    if (typeof body.threshold !== "string" || !/^[1-9]\d*$/.test(body.threshold)) {
      return NextResponse.json({ error: "threshold must be a positive integer in stroops." }, { status: 400 });
    }

    const claimSubscription = (await defaultSubscriptionStore.getSubscriptionsForAddress(address)).some(
      (subscription) =>
        subscription.status === "active" &&
        subscription.eventTypes.includes("claim") &&
        isDestinationVerified(subscription),
    );
    if (!claimSubscription) {
      return NextResponse.json(
        { error: "Add an active, verified notification channel that includes claim events first." },
        { status: 400 },
      );
    }

    const rule = defaultClaimThresholdStore.add({
      address,
      asset: body.asset,
      threshold: body.threshold,
    });
    return NextResponse.json({ rule }, { status: 201 });
  } catch (error) {
    if (error instanceof RangeError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof Error && error.message === "A threshold rule already exists for this asset") {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to create threshold rule." },
      { status: 500 },
    );
  }
}

export async function DELETE(req: Request) {
  try {
    const url = new URL(req.url);
    const id = url.searchParams.get("id");
    const address = url.searchParams.get("address");
    if (!id || !isWalletAddress(address)) {
      return NextResponse.json({ error: "A rule id and valid Stellar account address are required." }, { status: 400 });
    }

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: "Wallet signature verification is required." }, { status: 401 });
    }
    const authError = authenticate(body, address);
    if (authError) return authError;
    if (!defaultClaimThresholdStore.remove(id, address)) {
      return NextResponse.json({ error: "Threshold rule not found." }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to delete threshold rule." },
      { status: 500 },
    );
  }
}
