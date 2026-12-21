import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

const stateDirectory = mkdtempSync(path.join(tmpdir(), "streampay-threshold-route-"));
process.env.STREAMPAY_NOTIFICATION_RULES_PATH = path.join(stateDirectory, "rules.json");

register(pathToFileURL(path.resolve(import.meta.dirname, "loader.mjs")).href);

const notificationsRoute = await import("../app/api/notifications/route.ts");
const thresholdsRoute = await import("../app/api/notifications/thresholds/route.ts");
const { defaultSubscriptionStore } = await import("../lib/notifications/store.ts");
const { defaultClaimThresholdStore } = await import("../lib/notifications/claim-thresholds.ts");

const API_URL = "http://localhost:3000/api/notifications";
const THRESHOLD_URL = `${API_URL}/thresholds`;
const asset = StrKey.encodeContract(Buffer.alloc(32));

function post(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function signChallenge(keypair: Keypair) {
  const challengeResponse = await notificationsRoute.POST(
    post(API_URL, { action: "challenge", address: keypair.publicKey() }),
  );
  assert.equal(challengeResponse.status, 200);
  const { challenge } = await challengeResponse.json();
  return {
    challengeText: challenge.message,
    signature: Buffer.from(keypair.sign(Buffer.from(challenge.message, "utf8"))).toString("base64"),
  };
}

async function subscribeToClaims(keypair: Keypair) {
  return notificationsRoute.POST(
    post(API_URL, {
      action: "subscribe",
      address: keypair.publicKey(),
      ...(await signChallenge(keypair)),
      channel: "email",
      config: { email: { email: "alerts@example.com", digest: "instant" } },
      eventTypes: ["claim"],
    }),
  );
}

describe("/api/notifications/thresholds", () => {
  beforeEach(() => {
    defaultSubscriptionStore.clear();
    defaultClaimThresholdStore.clear();
  });

  after(() => {
    rmSync(stateDirectory, { recursive: true, force: true });
  });

  it("requires a verified claim subscription and wallet signature", async () => {
    const keypair = Keypair.random();
    const address = keypair.publicKey();
    const unauthorized = await thresholdsRoute.POST(
      post(THRESHOLD_URL, { address, asset, threshold: "100" }),
    );
    assert.equal(unauthorized.status, 401);

    const noSubscription = await thresholdsRoute.POST(
      post(THRESHOLD_URL, {
        address,
        asset,
        threshold: "100",
        ...(await signChallenge(keypair)),
      }),
    );
    assert.equal(noSubscription.status, 400);
  });

  it("creates, lists, and owner-authorizes rule deletion", async () => {
    const keypair = Keypair.random();
    assert.equal((await subscribeToClaims(keypair)).status, 200);
    const address = keypair.publicKey();
    const created = await thresholdsRoute.POST(
      post(THRESHOLD_URL, {
        address,
        asset,
        threshold: "100",
        ...(await signChallenge(keypair)),
      }),
    );
    assert.equal(created.status, 201);
    const { rule } = await created.json();

    const listed = await thresholdsRoute.GET(
      new Request(`${THRESHOLD_URL}?address=${address}`),
    );
    assert.equal((await listed.json()).rules.length, 1);

    const otherOwner = Keypair.random();
    const denied = await thresholdsRoute.DELETE(
      new Request(`${THRESHOLD_URL}?id=${rule.id}&address=${otherOwner.publicKey()}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(await signChallenge(otherOwner)),
      }),
    );
    assert.equal(denied.status, 404);

    const removed = await thresholdsRoute.DELETE(
      new Request(`${THRESHOLD_URL}?id=${rule.id}&address=${address}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(await signChallenge(keypair)),
      }),
    );
    assert.equal(removed.status, 200);
    assert.equal(defaultClaimThresholdStore.list(address).length, 0);
  });
});
