import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

process.env.NOTIFICATION_AUTH_SECRET =
  process.env.NOTIFICATION_AUTH_SECRET || "test-notification-auth-secret-32bytes";

register(pathToFileURL(path.resolve(import.meta.dirname, "loader.mjs")).href);

const notificationsRoute = await import("../app/api/notifications/route.ts");
const historyRoute = await import("../app/api/notifications/history/route.ts");
const { defaultSubscriptionStore } = await import("../lib/notifications/store.ts");

async function issueSignedChallenge(keypair: Keypair) {
  const address = keypair.publicKey();
  const challengeRes = await notificationsRoute.POST(
    new Request("http://localhost:3000/api/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "challenge", address }),
    })
  );
  assert.equal(challengeRes.status, 200);
  const { challenge } = (await challengeRes.json()) as {
    challenge: { message: string };
  };
  const sig = Buffer.from(
    keypair.sign(Buffer.from(challenge.message, "utf8"))
  ).toString("base64");
  return { address, challengeText: challenge.message, signature: sig };
}

describe("Notifications Audit API Routes & Auth Scoping", () => {
  beforeEach(() => {
    defaultSubscriptionStore.clear();
  });

  it("rejects unauthenticated history reads with 401 and scopes history to verified address", async () => {
    const owner = Keypair.random();
    const other = Keypair.random();

    const ownerSigned = await issueSignedChallenge(owner);
    const subRes = await notificationsRoute.POST(
      new Request("http://localhost:3000/api/notifications", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-streampay-source": "UI", // Should be ignored (derived server-side)
        },
        body: JSON.stringify({
          action: "subscribe",
          address: ownerSigned.address,
          challengeText: ownerSigned.challengeText,
          signature: ownerSigned.signature,
          source: "UI", // Should be ignored (derived server-side)
          channel: "email",
          config: { email: { email: "owner.secret@example.com", digest: "instant" } },
          eventTypes: ["claim"],
          digest: "instant",
        }),
      })
    );
    assert.equal(subRes.status, 200);
    const { authToken: ownerToken } = (await subRes.json()) as { authToken: string };

    // 1. Unauthenticated GET history -> 401
    const unauthRes = await historyRoute.GET(
      new Request(
        `http://localhost:3000/api/notifications/history?address=${ownerSigned.address}`
      )
    );
    assert.equal(unauthRes.status, 401);

    // 2. Other address's token cannot read owner's history -> 401
    const otherSigned = await issueSignedChallenge(other);
    const verifyOtherRes = await notificationsRoute.POST(
      new Request("http://localhost:3000/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "verify",
          address: otherSigned.address,
          challengeText: otherSigned.challengeText,
          signature: otherSigned.signature,
        }),
      })
    );
    const { authToken: otherToken } = (await verifyOtherRes.json()) as {
      authToken: string;
    };

    const crossTenantRes = await historyRoute.GET(
      new Request(
        `http://localhost:3000/api/notifications/history?address=${ownerSigned.address}`,
        { headers: { Authorization: `Bearer ${otherToken}` } }
      )
    );
    assert.equal(crossTenantRes.status, 401);

    // 3. Owner's token returns masked history newest-first
    const ownerHistoryRes = await historyRoute.GET(
      new Request(
        `http://localhost:3000/api/notifications/history?address=${ownerSigned.address}&page=1&pageSize=10`,
        { headers: { Authorization: `Bearer ${ownerToken}` } }
      )
    );
    assert.equal(ownerHistoryRes.status, 200);
    const historyBody = (await ownerHistoryRes.json()) as {
      total: number;
      entries: Array<{
        action: string;
        outcome: string;
        source: string;
        destinationMasked: string;
      }>;
    };
    assert.equal(historyBody.total, 1);
    assert.equal(historyBody.entries[0].action, "subscribe");
    assert.equal(historyBody.entries[0].outcome, "applied");
    assert.equal(historyBody.entries[0].source, "API");
    assert.equal(historyBody.entries[0].destinationMasked, "ow***@example.com");
    assert.equal(JSON.stringify(historyBody).includes("owner.secret"), false);
  });

  it("logs failed/unauthenticated mutation attempts as rejected without modifying subscriptions", async () => {
    const owner = Keypair.random();
    const attacker = Keypair.random();

    const ownerSigned = await issueSignedChallenge(owner);
    const subRes = await notificationsRoute.POST(
      new Request("http://localhost:3000/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "subscribe",
          address: ownerSigned.address,
          challengeText: ownerSigned.challengeText,
          signature: ownerSigned.signature,
          channel: "email",
          config: { email: { email: "alice@example.com", digest: "instant" } },
          eventTypes: ["claim"],
        }),
      })
    );
    const { subscription, authToken } = (await subRes.json()) as {
      subscription: { id: string };
      authToken: string;
    };

    // Unauthenticated DELETE -> 401 + rejected audit entry
    const unauthDel = await notificationsRoute.DELETE(
      new Request(
        `http://localhost:3000/api/notifications?id=${subscription.id}&address=${ownerSigned.address}`,
        { method: "DELETE" }
      )
    );
    assert.equal(unauthDel.status, 401);

    // Wrong keypair PATCH -> 401 + rejected audit entry
    const attackerChallenge = await issueSignedChallenge(owner);
    const badSig = Buffer.from(
      attacker.sign(Buffer.from(attackerChallenge.challengeText, "utf8"))
    ).toString("base64");
    const badPatch = await notificationsRoute.PATCH(
      new Request("http://localhost:3000/api/notifications", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: subscription.id,
          address: ownerSigned.address,
          challengeText: attackerChallenge.challengeText,
          signature: badSig,
          digest: "daily_digest",
        }),
      })
    );
    assert.equal(badPatch.status, 401);

    // Subscription is still active and unchanged
    const subs = await defaultSubscriptionStore.getSubscriptionsForAddress(
      ownerSigned.address
    );
    assert.equal(subs.length, 1);
    assert.equal(subs[0].digest, "instant");

    // History shows 1 applied subscribe + 2 rejected attempts (never marked "applied")
    const histRes = await historyRoute.GET(
      new Request(
        `http://localhost:3000/api/notifications/history?address=${ownerSigned.address}`,
        { headers: { Authorization: `Bearer ${authToken}` } }
      )
    );
    const hist = (await histRes.json()) as {
      entries: Array<{ action: string; outcome: string; actorProofType: string }>;
    };
    assert.equal(hist.entries.length, 3);
    assert.equal(hist.entries[0].outcome, "rejected");
    assert.equal(hist.entries[1].outcome, "rejected");
    assert.equal(hist.entries[2].outcome, "applied");
  });

  it("blocks any modification or deletion of audit history via HTTP 405", async () => {
    const postRes = await historyRoute.POST();
    const putRes = await historyRoute.PUT();
    const patchRes = await historyRoute.PATCH();
    const delRes = await historyRoute.DELETE();

    assert.equal(postRes.status, 405);
    assert.equal(putRes.status, 405);
    assert.equal(patchRes.status, 405);
    assert.equal(delRes.status, 405);
  });

  it("supports webhook secret rotation end to end and redacts secrets in audit history", async () => {
    const owner = Keypair.random();
    const signed = await issueSignedChallenge(owner);

    const subRes = await notificationsRoute.POST(
      new Request("http://localhost:3000/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-streampay-source": "UI" },
        body: JSON.stringify({
          action: "subscribe",
          address: signed.address,
          challengeText: signed.challengeText,
          signature: signed.signature,
          channel: "webhook",
          config: {
            webhook: { url: "https://hooks.example.com/notify", secret: "whsec_initial_aaa" },
          },
          eventTypes: ["claim"],
        }),
      })
    );
    assert.equal(subRes.status, 200);
    const { subscription, authToken } = (await subRes.json()) as {
      subscription: { id: string };
      authToken: string;
    };

    // Rotate via PATCH
    const patchRes = await notificationsRoute.PATCH(
      new Request("http://localhost:3000/api/notifications", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
          "x-streampay-source": "UI",
        },
        body: JSON.stringify({
          id: subscription.id,
          address: signed.address,
          webhookSecret: "whsec_rotated_bbb",
        }),
      })
    );
    assert.equal(patchRes.status, 200);

    // Rotate via POST action: "rotate_secret"
    const rotateRes = await notificationsRoute.POST(
      new Request("http://localhost:3000/api/notifications", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          action: "rotate_secret",
          id: subscription.id,
          address: signed.address,
          newSecret: "whsec_rotated_ccc",
        }),
      })
    );
    assert.equal(rotateRes.status, 200);

    const stored = await defaultSubscriptionStore.getSubscriptionsForAddress(signed.address);
    assert.equal(stored[0].config.webhook?.secret, "whsec_rotated_ccc");
    assert.equal(stored[0].config.webhook?.url, "https://hooks.example.com/notify");

    const histRes = await historyRoute.GET(
      new Request(
        `http://localhost:3000/api/notifications/history?address=${signed.address}&pageSize=100`,
        { headers: { Authorization: `Bearer ${authToken}` } }
      )
    );
    assert.equal(histRes.status, 200);
    const histBody = (await histRes.json()) as {
      total: number;
      entries: Array<{ outcome: string; changes: Array<{ field: string; before: unknown; after: unknown }> }>;
    };
    assert.equal(histBody.total, 3);
    assert.equal(histBody.entries[0].outcome, "applied");
    assert.deepEqual(histBody.entries[0].changes, [
      { field: "webhookSecret", before: "[REDACTED]", after: "[REDACTED]" },
    ]);
    assert.equal(JSON.stringify(histBody).includes("whsec_initial_aaa"), false);
    assert.equal(JSON.stringify(histBody).includes("whsec_rotated_bbb"), false);
    assert.equal(JSON.stringify(histBody).includes("whsec_rotated_ccc"), false);
  });

  it("rate-limits unauthenticated flooding and preserves authenticated audit entries", async () => {
    const owner = Keypair.random();
    const signed = await issueSignedChallenge(owner);

    const subRes = await notificationsRoute.POST(
      new Request("http://localhost:3000/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "subscribe",
          address: signed.address,
          challengeText: signed.challengeText,
          signature: signed.signature,
          channel: "email",
          config: { email: { email: "keepme@example.com", digest: "instant" } },
          eventTypes: ["claim"],
        }),
      })
    );
    assert.equal(subRes.status, 200);
    const { subscription, authToken } = (await subRes.json()) as {
      subscription: { id: string };
      authToken: string;
    };

    // Flood 35 unauthenticated DELETE attempts; rate limiter should return 429
    let got429 = false;
    for (let i = 0; i < 35; i++) {
      const res = await notificationsRoute.DELETE(
        new Request(
          `http://localhost:3000/api/notifications?id=${subscription.id}&address=${signed.address}`,
          { method: "DELETE" }
        )
      );
      if (res.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true);

    const histRes = await historyRoute.GET(
      new Request(
        `http://localhost:3000/api/notifications/history?address=${signed.address}&pageSize=100`,
        { headers: { Authorization: `Bearer ${authToken}` } }
      )
    );
    assert.equal(histRes.status, 200);
    const histBody = (await histRes.json()) as {
      prunedCount: number;
      entries: Array<{ outcome: string; action: string }>;
    };
    assert.equal(histBody.prunedCount, 0);
    assert.ok(
      histBody.entries.some((e) => e.outcome === "applied" && e.action === "subscribe")
    );
  });
});
