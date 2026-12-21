// @signing-scope test-only reason="signs throwaway challenge payloads with random keypairs"
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import { strict as assert } from "node:assert";
import { Keypair } from "@stellar/stellar-sdk";
import {
  createVerificationChallenge,
  verifySignatureChallenge,
  checkRateLimit,
  issueAuthSessionToken,
  verifyAuthSessionToken,
} from "./challenge.ts";
import { resolveAuditSource } from "./auth.ts";
import {
  SubscriptionStore,
  DIGEST_BUFFER_MAX_EVENTS,
  DIGEST_EVENT_MAX_AGE_MS,
  DIGEST_RETRY_BASE_MS,
  AUDIT_RETENTION_CAP_PER_ADDRESS,
  maskEmailLocalPart,
} from "./store.ts";
import {
  WebhookNotifier,
  EmailNotifier,
  TelegramNotifier,
  MockSinkNotifier,
  type FetchFunction,
} from "./notifiers.ts";
import {
  NotificationDispatcher,
  computeExponentialBackoff,
} from "./dispatcher.ts";
import type { StreamEvent, OutgoingNotification } from "./types.ts";
import {
  canonicalizeTimeZone,
  computeNextDigestAt,
  previousDigestAt,
  resolveLocalTime,
  getZonedParts,
  type DigestSchedule,
} from "./digest-schedule.ts";

describe("Notifications System", () => {
  let store: SubscriptionStore;

  beforeEach(() => {
    store = new SubscriptionStore();
  });

  describe("Abuse Controls & Signature Verification", () => {
    it("generates and verifies ed25519 signed challenges", () => {
      const keypair = Keypair.random();
      const address = keypair.publicKey();

      const challenge = createVerificationChallenge(address, 300);
      assert.ok(challenge.message.includes(address));
      assert.ok(challenge.nonce.length > 0);

      // Sign challenge using account private key
      const signature = keypair.sign(Buffer.from(challenge.message, "utf8"));
      const result = verifySignatureChallenge(
        challenge.message,
        signature,
        address
      );

      assert.equal(result.valid, true);
    });

    it("rejects challenge signed by wrong keypair or tampered message", () => {
      const legitKeypair = Keypair.random();
      const attackerKeypair = Keypair.random();
      const address = legitKeypair.publicKey();

      const challenge = createVerificationChallenge(address, 300);

      // Attacker signs the message intended for legitKeypair
      const attackerSig = attackerKeypair.sign(
        Buffer.from(challenge.message, "utf8")
      );
      const result = verifySignatureChallenge(
        challenge.message,
        attackerSig,
        address
      );

      assert.equal(result.valid, false);
      assert.ok(result.reason?.includes("failed") || result.reason?.includes("verification"));
    });

    it("enforces replay protection by consuming nonces", () => {
      const keypair = Keypair.random();
      const address = keypair.publicKey();

      const challenge = createVerificationChallenge(address, 300);
      const signature = keypair.sign(Buffer.from(challenge.message, "utf8"));

      // First verification succeeds and consumes nonce
      const first = verifySignatureChallenge(challenge.message, signature, address);
      assert.equal(first.valid, true);

      // Replay attack with same challenge fails
      const replay = verifySignatureChallenge(challenge.message, signature, address);
      assert.equal(replay.valid, false);
      assert.ok(replay.reason?.includes("nonce"));
    });

    it("enforces rate limits per address", () => {
      const testAddr = "G_RATE_LIMIT_TEST";
      // Allow up to 3 attempts in test window
      for (let i = 0; i < 3; i++) {
        assert.equal(checkRateLimit(testAddr, 3, 60), true);
      }
      // 4th attempt should be blocked
      assert.equal(checkRateLimit(testAddr, 3, 60), false);
    });

    it("fails closed for session tokens when NOTIFICATION_AUTH_SECRET is missing", () => {
      const prev = process.env.NOTIFICATION_AUTH_SECRET;
      try {
        delete process.env.NOTIFICATION_AUTH_SECRET;
        assert.throws(
          () => issueAuthSessionToken("GBZ...TEST"),
          /NOTIFICATION_AUTH_SECRET/
        );
        const verifyRes = verifyAuthSessionToken("abc.def", "GBZ...TEST");
        assert.equal(verifyRes.valid, false);

        process.env.NOTIFICATION_AUTH_SECRET = "configured-test-secret";
        const token = issueAuthSessionToken("GBZ...TEST");
        assert.equal(verifyAuthSessionToken(token, "GBZ...TEST").valid, true);

        // Removing the secret afterwards also fails closed
        delete process.env.NOTIFICATION_AUTH_SECRET;
        assert.equal(verifyAuthSessionToken(token, "GBZ...TEST").valid, false);
      } finally {
        if (prev !== undefined) process.env.NOTIFICATION_AUTH_SECRET = prev;
        else delete process.env.NOTIFICATION_AUTH_SECRET;
      }
    });

    it("derives audit source server-side and ignores caller spoofing", () => {
      const spoofedReq = new Request("http://localhost:3000/api/notifications", {
        method: "POST",
        headers: { "x-streampay-source": "UI" },
      });
      assert.equal(resolveAuditSource(spoofedReq), "API");

      const browserUiReq = new Request("http://localhost:3000/api/notifications", {
        method: "POST",
        headers: {
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "cors",
        },
      });
      assert.equal(resolveAuditSource(browserUiReq), "UI");
    });
  });

  describe("Subscription Store", () => {
    it("registers and queries subscriptions by address and event type", async () => {
      const address = "GBZ...STAKEHOLDER";
      const sub = await store.addSubscription({
        address,
        channel: "webhook",
        config: { webhook: { url: "https://example.com/webhook", secret: "sec123" } },
        eventTypes: ["claim", "cancel"],
        digest: "instant",
      });

      assert.ok(sub.id.startsWith("sub_"));
      assert.equal(sub.status, "active");

      const userSubs = await store.getSubscriptionsForAddress(address);
      assert.equal(userSubs.length, 1);
      assert.equal(userSubs[0].id, sub.id);

      // Matching event
      const claimEvent: StreamEvent = {
        id: "evt_1",
        type: "claim",
        address,
        timestamp: Math.floor(Date.now() / 1000),
        payload: {
          streamId: "42",
          sender: "GBZ...SENDER",
          recipient: address,
          token: "CAS...USDC",
          deposit: "1000",
          amount: "250",
        },
      };

      const matched = await store.findSubscriptionsForEvent(claimEvent);
      assert.equal(matched.length, 1);
      assert.equal(matched[0].id, sub.id);

      // Non-matching event type
      const createdEvent: StreamEvent = {
        ...claimEvent,
        type: "created",
      };
      const notMatched = await store.findSubscriptionsForEvent(createdEvent);
      assert.equal(notMatched.length, 0);
    });

    it("prevents unauthorized deletion of subscriptions", async () => {
      const owner = "GBZ...OWNER";
      const imposter = "GBZ...IMPOSTER";

      const sub = await store.addSubscription({
        address: owner,
        channel: "email",
        config: { email: { email: "alice@example.com", digest: "instant" } },
        eventTypes: ["cancel"],
      });

      // Imposter fails to delete
      const deletedByImposter = await store.removeSubscription(sub.id, imposter);
      assert.equal(deletedByImposter, false);

      // Owner successfully deletes
      const deletedByOwner = await store.removeSubscription(sub.id, owner);
      assert.equal(deletedByOwner, true);
    });
  });

  describe("Preference Change Audit History (Append-Only Store)", () => {
    it("records subscribe, digest/channel/email updates, and unsubscribe with masked before/after", async () => {
      const address = "GBZ...AUDIT_USER";

      const sub = await store.addSubscription(
        {
          address,
          channel: "email",
          config: { email: { email: "alice.wonder@example.com", digest: "instant" } },
          eventTypes: ["claim", "cancel"],
          digest: "instant",
        },
        { actorProofType: "signature_challenge", source: "UI" }
      );

      // Update digest
      await store.updateSubscription(
        sub.id,
        address,
        { digest: "daily_digest" },
        { actorProofType: "signature_challenge", source: "UI" }
      );

      // Change email address (old and new must both be masked)
      await store.updateSubscription(
        sub.id,
        address,
        { config: { email: { email: "bob.builder@example.com", digest: "daily_digest" } } },
        { actorProofType: "signature_challenge", source: "API" }
      );

      // Change channel to webhook
      await store.updateSubscription(
        sub.id,
        address,
        {
          channel: "webhook",
          config: { webhook: { url: "https://hooks.example.com/secret-path", secret: "whsec_123" } },
        },
        { actorProofType: "signature_challenge", source: "UI" }
      );

      // Unsubscribe
      const removed = await store.removeSubscription(sub.id, address, {
        actorProofType: "signature_challenge",
        source: "UI",
      });
      assert.equal(removed, true);

      const history = await store.getAuditHistory(address, { page: 1, pageSize: 10 });
      assert.equal(history.total, 5);
      // Newest-first ordering
      assert.deepEqual(
        history.entries.map((e) => e.sequence),
        [5, 4, 3, 2, 1]
      );

      const [unsubEntry, channelEntry, emailEntry, digestEntry, subEntry] = history.entries;

      assert.equal(subEntry.action, "subscribe");
      assert.equal(subEntry.outcome, "applied");
      assert.equal(subEntry.actorProofType, "signature_challenge");
      assert.equal(subEntry.source, "UI");
      assert.equal(subEntry.destinationMasked, "al***@example.com");

      assert.equal(digestEntry.action, "update");
      assert.deepEqual(digestEntry.changes, [
        { field: "digest", before: "instant", after: "daily_digest" },
      ]);

      assert.equal(emailEntry.action, "update");
      assert.equal(emailEntry.source, "API");
      assert.deepEqual(emailEntry.changes, [
        {
          field: "destination",
          before: "al***@example.com",
          after: "bo***@example.com",
        },
      ]);
      // Ensure raw email local-parts never appear in serialized history
      const serialized = JSON.stringify(history);
      assert.equal(serialized.includes("alice.wonder"), false);
      assert.equal(serialized.includes("bob.builder"), false);
      assert.equal(serialized.includes("whsec_123"), false);
      assert.equal(serialized.includes("secret-path"), false);

      assert.equal(channelEntry.changes[0].field, "channel");
      assert.equal(channelEntry.changes[0].before, "email");
      assert.equal(channelEntry.changes[0].after, "webhook");
      assert.equal(channelEntry.destinationMasked, "https://hooks.example.com/***");

      assert.equal(unsubEntry.action, "unsubscribe");
      assert.equal(unsubEntry.outcome, "applied");
      assert.equal(unsubEntry.changes.find((c) => c.field === "status")?.after, "removed");
    });

    it("masks short and standard email local-parts consistently", () => {
      assert.equal(maskEmailLocalPart("a@example.com"), "*@example.com");
      assert.equal(maskEmailLocalPart("ab@example.com"), "a*@example.com");
      assert.equal(maskEmailLocalPart("alice@example.com"), "al***@example.com");
      assert.equal(maskEmailLocalPart("invalid"), "unknown");
    });

    it("marks no-op updates as outcome 'no_op' with empty changes", async () => {
      const address = "GBZ...NOOP_USER";
      const sub = await store.addSubscription({
        address,
        channel: "email",
        config: { email: { email: "same@example.com", digest: "instant" } },
        eventTypes: ["claim", "cancel"],
        digest: "instant",
      });

      await store.updateSubscription(sub.id, address, {
        digest: "instant",
        eventTypes: ["cancel", "claim"], // same set, different order
      });

      const history = await store.getAuditHistory(address);
      assert.equal(history.total, 2);
      assert.equal(history.entries[0].outcome, "no_op");
      assert.equal(history.entries[0].changes.length, 0);
    });

    it("serializes concurrent updates with strictly monotonic per-address sequence numbers", async () => {
      const address = "GBZ...CONCURRENT";
      const sub = await store.addSubscription({
        address,
        channel: "webhook",
        config: { webhook: { url: "https://example.com/hook", secret: "s" } },
        eventTypes: ["claim"],
        digest: "instant",
      });

      await Promise.all(
        Array.from({ length: 15 }, (_, idx) =>
          store.updateSubscription(sub.id, address, {
            digest: idx % 2 === 0 ? "daily_digest" : "hourly_digest",
          })
        )
      );

      const history = await store.getAuditHistory(address, { page: 1, pageSize: 50 });
      assert.equal(history.total, 16);
      const sequences = history.entries.map((e) => e.sequence);
      // Newest-first: 16, 15, ..., 1
      assert.deepEqual(
        sequences,
        Array.from({ length: 16 }, (_, i) => 16 - i)
      );
    });

    it("paginates audit history newest-first", async () => {
      const address = "GBZ...PAGINATION";
      const sub = await store.addSubscription({
        address,
        channel: "telegram",
        config: { telegram: { chatId: "123456789" } },
        eventTypes: ["claim"],
      });

      for (let i = 0; i < 4; i++) {
        await store.updateStatus(sub.id, address, i % 2 === 0 ? "paused" : "active");
      }

      const page1 = await store.getAuditHistory(address, { page: 1, pageSize: 2 });
      assert.equal(page1.total, 5);
      assert.equal(page1.totalPages, 3);
      assert.equal(page1.hasMore, true);
      assert.deepEqual(page1.entries.map((e) => e.sequence), [5, 4]);

      const page2 = await store.getAuditHistory(address, { page: 2, pageSize: 2 });
      assert.equal(page2.hasMore, true);
      assert.deepEqual(page2.entries.map((e) => e.sequence), [3, 2]);

      const page3 = await store.getAuditHistory(address, { page: 3, pageSize: 2 });
      assert.equal(page3.hasMore, false);
      assert.deepEqual(page3.entries.map((e) => e.sequence), [1]);
    });

    it("enforces bounded retention (200 entries default) and notes pruned count", async () => {
      assert.equal(AUDIT_RETENTION_CAP_PER_ADDRESS, 200);

      const address = "GBZ...RETENTION";
      const sub = await store.addSubscription({
        address,
        channel: "telegram",
        config: { telegram: { chatId: "99887766" } },
        eventTypes: ["claim"],
      });

      for (let i = 0; i < 205; i++) {
        await store.updateStatus(sub.id, address, i % 2 === 0 ? "paused" : "active");
      }

      // 1 subscribe + 205 updates = 206 total, 6 oldest pruned
      const history = await store.getAuditHistory(address, { page: 1, pageSize: 10 });
      assert.equal(history.total, 200);
      assert.equal(history.prunedCount, 6);
      assert.equal(history.entries[0].sequence, 206);

      const oldestPage = await store.getAuditHistory(address, { page: 20, pageSize: 10 });
      assert.equal(oldestPage.entries[oldestPage.entries.length - 1].sequence, 7);
    });

    it("enforces append-only immutability on stored and returned audit entries", async () => {
      const address = "GBZ...IMMUTABLE";
      await store.addSubscription({
        address,
        channel: "email",
        config: { email: { email: "immutable@example.com", digest: "instant" } },
        eventTypes: ["claim"],
      });

      // Store must not expose update/delete methods for audit entries
      const storeRecord = store as unknown as Record<string, unknown>;
      assert.equal(storeRecord.updateAuditEntry, undefined);
      assert.equal(storeRecord.deleteAuditEntry, undefined);

      const page = await store.getAuditHistory(address);
      const entry = page.entries[0];
      assert.equal(Object.isFrozen(entry), true);
      assert.equal(Object.isFrozen(entry.changes), true);
      assert.throws(() => {
        (entry as { outcome: string }).outcome = "rejected";
      }, TypeError);
    });

    it("records rejected attempts clearly without marking them as applied", async () => {
      const address = "GBZ...REJECTED";
      await store.recordRejectedAttempt({
        address,
        action: "unsubscribe",
        subscriptionId: "sub_123",
        source: "API",
        actorProofType: "none",
        reason: "Missing signature challenge",
      });

      const history = await store.getAuditHistory(address);
      assert.equal(history.total, 1);
      assert.equal(history.entries[0].outcome, "rejected");
      assert.equal(history.entries[0].actorProofType, "none");
      assert.equal(history.entries[0].changes.length, 0);
      assert.equal(history.entries[0].reason, "Missing signature challenge");
    });

    it("prevents unauthenticated flooding from erasing or rolling over authenticated audit history", async () => {
      const address = "GBZ...FLOOD_PROTECTED";
      const sub = await store.addSubscription({
        address,
        channel: "email",
        config: { email: { email: "victim@example.com", digest: "instant" } },
        eventTypes: ["claim"],
      });

      // Flood 250 rejected attempts (exceeds 200-entry authenticated cap)
      for (let i = 0; i < 250; i++) {
        await store.recordRejectedAttempt({
          address,
          action: "unsubscribe",
          subscriptionId: sub.id,
          source: "API",
          actorProofType: "none",
          reason: `Unauthenticated flood #${i}`,
        });
      }

      const history = await store.getAuditHistory(address, { page: 1, pageSize: 100 });
      assert.equal(history.prunedCount, 0);
      const authEntries = history.entries.filter((e) => e.outcome === "applied");
      assert.equal(authEntries.length, 1);
      assert.equal(authEntries[0].action, "subscribe");
      assert.equal(authEntries[0].destinationMasked, "vi***@example.com");
    });

    it("supports webhook secret rotation without dropping it as no-op and redacts secrets in audit", async () => {
      const address = "GBZ...ROTATE_SECRET";
      const sub = await store.addSubscription({
        address,
        channel: "webhook",
        config: {
          webhook: {
            url: "https://hooks.example.com/events",
            secret: "whsec_old_secret_111",
          },
        },
        eventTypes: ["claim"],
      });

      // Rotate via webhookSecret while keeping the same URL
      const rotated = await store.updateSubscription(
        sub.id,
        address,
        { webhookSecret: "whsec_new_secret_222" },
        { actorProofType: "signature_challenge", source: "UI" }
      );
      assert.ok(rotated);
      assert.equal(rotated.config.webhook?.url, "https://hooks.example.com/events");
      assert.equal(rotated.config.webhook?.secret, "whsec_new_secret_222");

      // Rotate again via config.webhook.secret with same URL
      const rotated2 = await store.updateSubscription(
        sub.id,
        address,
        {
          config: {
            webhook: {
              url: "https://hooks.example.com/events",
              secret: "whsec_new_secret_333",
            },
          },
        },
        { actorProofType: "signature_challenge", source: "API" }
      );
      assert.ok(rotated2);
      assert.equal(rotated2.config.webhook?.secret, "whsec_new_secret_333");

      const history = await store.getAuditHistory(address, { page: 1, pageSize: 10 });
      assert.equal(history.total, 3);
      assert.equal(history.entries[0].outcome, "applied");
      assert.deepEqual(history.entries[0].changes, [
        { field: "webhookSecret", before: "[REDACTED]", after: "[REDACTED]" },
      ]);
      assert.equal(history.entries[1].outcome, "applied");
      assert.deepEqual(history.entries[1].changes, [
        { field: "webhookSecret", before: "[REDACTED]", after: "[REDACTED]" },
      ]);

      const serialized = JSON.stringify(history);
      assert.equal(serialized.includes("whsec_old_secret_111"), false);
      assert.equal(serialized.includes("whsec_new_secret_222"), false);
      assert.equal(serialized.includes("whsec_new_secret_333"), false);
    });
  });

  describe("Dispatch Worker & Retry-Math Semantics", () => {
    it("strictly bounds exponential backoff math and jitter", () => {
      // Config: base 1000ms, max 32000ms, jitter 0.2 (+/- 20%)
      const config = { baseDelayMs: 1000, maxDelayMs: 32000, maxRetries: 5, jitterFactor: 0.2 };

      for (let attempt = 0; attempt <= 6; attempt++) {
        const delay = computeExponentialBackoff(attempt, config);
        const expectedCenter = Math.min(32000, 1000 * Math.pow(2, attempt));
        const minExpected = expectedCenter * 0.8;
        const maxExpected = expectedCenter * 1.2;

        assert.ok(
          delay >= minExpected && delay <= maxExpected,
          `Attempt ${attempt}: delay ${delay} outside expected bounds [${minExpected}, ${maxExpected}]`
        );
      }
    });

    it("dispatches events with at-least-once guarantee and idempotency keys", async () => {
      const address = "GBZ...RECIPIENT";
      const sink = new MockSinkNotifier("webhook");
      const dispatcher = new NotificationDispatcher(store, {
        baseDelayMs: 10,
        maxDelayMs: 50,
        maxRetries: 2,
        jitterFactor: 0,
      });
      dispatcher.registerNotifier(sink);

      await store.addSubscription({
        address,
        channel: "webhook",
        config: { webhook: { url: "https://mock.local/events", secret: "test_secret" } },
        eventTypes: ["claim"],
      });

      const event: StreamEvent = {
        id: "evt_claim_999",
        type: "claim",
        address,
        timestamp: 1700000000,
        payload: {
          streamId: "99",
          sender: "GBZ...SENDER",
          recipient: address,
          token: "CAS...XLM",
          deposit: "50000",
          amount: "5000",
        },
      };

      const result = await dispatcher.dispatchStreamEvent(event);
      assert.equal(result.dispatchedCount, 1);
      assert.equal(result.successCount, 1);
      assert.equal(result.failureCount, 0);

      assert.equal(sink.delivered.length, 1);
      const delivery = sink.delivered[0];
      assert.equal(delivery.idempotencyKey.includes("evt_claim_999"), true);
      assert.equal(delivery.event.payload.streamId, "99");
    });

    it("retries on transient failures and succeeds after backoff", async () => {
      const address = "GBZ...RETRY_TEST";
      const sink = new MockSinkNotifier("webhook");
      sink.failAttempts = 2; // Fails twice then succeeds on attempt 3

      const dispatcher = new NotificationDispatcher(store, {
        baseDelayMs: 10,
        maxDelayMs: 50,
        maxRetries: 3,
        jitterFactor: 0,
      });
      dispatcher.registerNotifier(sink);

      await store.addSubscription({
        address,
        channel: "webhook",
        config: { webhook: { url: "https://mock.local/retry", secret: "secret" } },
        eventTypes: ["liveness"],
      });

      const event: StreamEvent = {
        id: "evt_live_1",
        type: "liveness",
        address,
        timestamp: 1700000000,
        payload: {
          streamId: "12",
          sender: address,
          recipient: "GBZ...OTHER",
          token: "CAS...TOKEN",
          deposit: "1000",
          remainingLedgers: 4000,
          reason: "TTL below critical threshold (cliff reached)",
        },
      };

      const result = await dispatcher.dispatchStreamEvent(event);
      assert.equal(result.successCount, 1);
      assert.equal(sink.delivered.length, 1);

      // Success resets failure counters on subscription
      const updated = await store.getSubscriptionsForAddress(address);
      assert.equal(updated[0].consecutiveFailures, 0);
    });

    it("detects email hard bounces and marks subscription bounced", async () => {
      const address = "GBZ...BOUNCE_TEST";
      const sink = new MockSinkNotifier("email");
      sink.isBounce = true;

      const dispatcher = new NotificationDispatcher(store, {
        baseDelayMs: 10,
        maxDelayMs: 50,
        maxRetries: 2,
        jitterFactor: 0,
      });
      dispatcher.registerNotifier(sink);

      await store.addSubscription({
        address,
        channel: "email",
        config: { email: { email: "nonexistent@nowhere.xyz", digest: "instant" } },
        eventTypes: ["cancel"],
      });

      const event: StreamEvent = {
        id: "evt_cancel_1",
        type: "cancel",
        address,
        timestamp: 1700000000,
        payload: {
          streamId: "15",
          sender: address,
          recipient: "GBZ...OTHER",
          token: "CAS...USDC",
          deposit: "5000",
          reason: "Stream cancelled by sender.",
        },
      };

      const result = await dispatcher.dispatchStreamEvent(event);
      assert.equal(result.failureCount, 1);

      const updated = await store.getSubscriptionsForAddress(address);
      assert.equal(updated[0].status, "bounced");
      assert.ok(updated[0].bounceReason?.includes("550"));
    });

    it("verifies webhook headers include HMAC signature and Idempotency-Key", async () => {
      let capturedHeaders: Record<string, string> = {};
      let capturedBody = "";

      const mockFetch: FetchFunction = (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedHeaders = (init?.headers as Record<string, string>) || {};
        capturedBody = String(init?.body || "");
        return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
      }) as FetchFunction;

      const webhookNotifier = new WebhookNotifier(mockFetch);
      const notification: OutgoingNotification = {
        id: "notif_header_test",
        idempotencyKey: "evt_test:sub_test",
        subscriptionId: "sub_test",
        address: "GBZ...TEST",
        channel: "webhook",
        event: {
          id: "evt_test",
          type: "claim",
          address: "GBZ...TEST",
          timestamp: 1700000000,
          payload: {
            streamId: "77",
            sender: "GBZ...SENDER",
            recipient: "GBZ...TEST",
            token: "CAS...USDC",
            deposit: "1000",
          },
        },
        config: {
          webhook: {
            url: "https://webhook.site/test",
            secret: "my_super_secret_key",
          },
        },
        attempt: 0,
        createdAt: 1700000000,
      };

      const res = await webhookNotifier.deliver(notification);
      assert.equal(res.success, true);
      assert.equal(capturedHeaders["Idempotency-Key"], "evt_test:sub_test");
      assert.ok(capturedHeaders["X-StreamPay-Signature"].startsWith("t="));
      assert.ok(capturedHeaders["X-StreamPay-Signature"].includes("v1="));
      assert.ok(capturedBody.includes("evt_test"));
    });

    it("tests email and telegram notifier adapters", async () => {
      let emailSent = false;
      const emailNotifier = new EmailNotifier({
        send: async () => {
          emailSent = true;
          return { ok: true };
        },
      });

      let telegramSent = false;
      const telegramNotifier = new TelegramNotifier({
        sendMessage: async () => {
          telegramSent = true;
          return { ok: true };
        },
      });

      const notification: OutgoingNotification = {
        id: "notif_adapter_test",
        idempotencyKey: "evt_adapt:sub_adapt",
        subscriptionId: "sub_adapt",
        address: "GBZ...TEST",
        channel: "email",
        event: {
          id: "evt_adapt",
          type: "claim",
          address: "GBZ...TEST",
          timestamp: 1700000000,
          payload: {
            streamId: "123",
            sender: "GBZ...SENDER",
            recipient: "GBZ...TEST",
            token: "CAS...USDC",
            deposit: "1000",
            amount: "100",
          },
        },
        config: {
          email: { email: "user@example.com", digest: "instant" },
          telegram: { chatId: "12345" },
        },
        attempt: 0,
        createdAt: 1700000000,
      };

      const emailResult = await emailNotifier.deliver(notification);
      assert.equal(emailResult.success, true);
      assert.equal(emailSent, true);

      const telegramResult = await telegramNotifier.deliver({
        ...notification,
        channel: "telegram",
      });
      assert.equal(telegramResult.success, true);
      assert.equal(telegramSent, true);
    });
  });

  describe("Timezone-aware digest scheduling (#875)", () => {
    const at = (iso: string): number => Date.parse(iso);
    const iso = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");
    const localHM = (ms: number, tz: string): string => {
      const p = getZonedParts(ms, tz);
      return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
    };
    /** Consecutive fire instants starting strictly after `fromMs`. */
    const fires = (fromMs: number, schedule: DigestSchedule, n: number): number[] => {
      const out: number[] = [];
      let cursor = fromMs;
      let served: number | undefined;
      for (let i = 0; i < n; i++) {
        cursor = computeNextDigestAt(cursor, schedule, served);
        served = cursor;
        out.push(cursor);
      }
      return out;
    };
    const NY_DAILY_9: DigestSchedule = {
      digest: "daily_digest",
      timeZone: "America/New_York",
      digestHourLocal: 9,
    };
    const digestEvent = (id: string, address: string, timestamp: number): StreamEvent => ({
      id,
      type: "claim",
      address,
      timestamp,
      payload: {
        streamId: "875",
        sender: "GBZ...SENDER",
        recipient: address,
        token: "CAS...USDC",
        deposit: "1000",
        amount: "10",
      },
    });
    const fastRetry = { baseDelayMs: 1, maxDelayMs: 2, maxRetries: 0, jitterFactor: 0 };

    afterEach(() => {
      mock.timers.reset();
    });

    it("validates IANA names and rejects unknown zones and raw offsets", () => {
      assert.equal(canonicalizeTimeZone("America/New_York"), "America/New_York");
      assert.equal(canonicalizeTimeZone("america/new_york"), "America/New_York");
      assert.equal(canonicalizeTimeZone("Asia/Kolkata"), "Asia/Kolkata");
      assert.equal(canonicalizeTimeZone("UTC"), "UTC");
      for (const bad of ["Mars/Olympus_Mons", "+05:30", "-0400", "", "   ", 42, null, undefined]) {
        assert.equal(canonicalizeTimeZone(bad), null, `expected ${String(bad)} to be rejected`);
      }
    });

    it("daily America/New_York 09:00 stays at 09:00 local across spring-forward (frozen clock)", () => {
      // 2026-03-08 02:00 EST -> 03:00 EDT.
      mock.timers.enable({ apis: ["Date"], now: at("2026-03-06T20:00:00Z") });
      const list = fires(Date.now(), NY_DAILY_9, 4);
      assert.deepEqual(list.map(iso), [
        "2026-03-07T14:00:00Z", // 09:00 EST (UTC-5)
        "2026-03-08T13:00:00Z", // 09:00 EDT (UTC-4) on the transition day
        "2026-03-09T13:00:00Z",
        "2026-03-10T13:00:00Z",
      ]);
      for (const t of list) assert.equal(localHM(t, "America/New_York"), "09:00");
    });

    it("daily America/New_York 09:00 stays at 09:00 local across fall-back (frozen clock)", () => {
      // 2026-11-01 02:00 EDT -> 01:00 EST.
      mock.timers.enable({ apis: ["Date"], now: at("2026-10-30T20:00:00Z") });
      const list = fires(Date.now(), NY_DAILY_9, 4);
      assert.deepEqual(list.map(iso), [
        "2026-10-31T13:00:00Z",
        "2026-11-01T14:00:00Z",
        "2026-11-02T14:00:00Z",
        "2026-11-03T14:00:00Z",
      ]);
      for (const t of list) assert.equal(localHM(t, "America/New_York"), "09:00");
    });

    it("spring-forward nonexistent hour fires once at the first valid instant after the gap", () => {
      const schedule: DigestSchedule = { ...NY_DAILY_9, digestHourLocal: 2 };
      const list = fires(at("2026-03-07T12:00:00Z"), schedule, 3);
      // 02:00 does not exist on 2026-03-08; the first valid instant is 03:00 EDT (07:00Z).
      assert.deepEqual(list.map(iso), [
        "2026-03-08T07:00:00Z",
        "2026-03-09T06:00:00Z",
        "2026-03-10T06:00:00Z",
      ]);
      assert.equal(localHM(list[0], "America/New_York"), "03:00");
      // A wall time inside the gap resolves to the same transition instant.
      assert.equal(iso(resolveLocalTime(Date.UTC(2026, 2, 8, 2, 30), "America/New_York")), "2026-03-08T07:00:00Z");
    });

    it("fall-back ambiguous hour fires once (earlier occurrence), not twice", () => {
      const schedule: DigestSchedule = { ...NY_DAILY_9, digestHourLocal: 1 };
      const list = fires(at("2026-10-31T12:00:00Z"), schedule, 3);
      // 01:00 happens at 05:00Z (EDT) and again at 06:00Z (EST); only the first fires.
      assert.deepEqual(list.map(iso), [
        "2026-11-01T05:00:00Z",
        "2026-11-02T06:00:00Z",
        "2026-11-03T06:00:00Z",
      ]);
      // Sitting inside the repeated hour does not produce a second fire that day.
      assert.equal(
        iso(computeNextDigestAt(at("2026-11-01T06:15:00Z"), schedule, list[0])),
        "2026-11-02T06:00:00Z"
      );
    });

    it("hourly digest aligns to local hour boundaries in a +05:30 zone (Asia/Kolkata, frozen clock)", () => {
      mock.timers.enable({ apis: ["Date"], now: at("2026-06-01T10:05:00Z") }); // 15:35 IST
      const schedule: DigestSchedule = { digest: "hourly_digest", timeZone: "Asia/Kolkata", digestHourLocal: 9 };
      const list = fires(Date.now(), schedule, 3);
      assert.deepEqual(list.map(iso), [
        "2026-06-01T10:30:00Z", // 16:00 IST
        "2026-06-01T11:30:00Z",
        "2026-06-01T12:30:00Z",
      ]);
      for (const t of list) assert.equal(getZonedParts(t, "Asia/Kolkata").minute, 0);
      assert.equal(iso(previousDigestAt(at("2026-06-01T11:29:59Z"), schedule)), "2026-06-01T10:30:00Z");
    });

    it("hourly digest across New York DST transitions never doubles or invents an hour", () => {
      const schedule: DigestSchedule = { digest: "hourly_digest", timeZone: "America/New_York", digestHourLocal: 0 };
      assert.deepEqual(fires(at("2026-03-08T05:10:00Z"), schedule, 3).map(iso), [
        "2026-03-08T06:00:00Z", // 01:00 EST
        "2026-03-08T07:00:00Z", // 03:00 EDT (02:00 does not exist)
        "2026-03-08T08:00:00Z",
      ]);
      assert.deepEqual(fires(at("2026-11-01T04:10:00Z"), schedule, 3).map(iso), [
        "2026-11-01T05:00:00Z", // 01:00 EDT
        "2026-11-01T07:00:00Z", // 02:00 EST (the repeated 01:00 does not fire again)
        "2026-11-01T08:00:00Z",
      ]);
    });

    it("subscriptions without a time zone keep the existing digest queue behaviour", async () => {
      const address = "GBZ...LEGACY";
      const sink = new MockSinkNotifier("email");
      const dispatcher = new NotificationDispatcher(store, fastRetry);
      dispatcher.registerNotifier(sink);

      const sub = await store.addSubscription({
        address,
        channel: "email",
        config: { email: { email: "legacy@example.com", digest: "daily_digest" } },
        eventTypes: ["claim"],
        digest: "daily_digest",
      });
      assert.equal(sub.timeZone, undefined);
      assert.equal(sub.digestHourLocal, undefined);
      assert.equal(sub.nextDigestAt, undefined);

      const result = await dispatcher.dispatchStreamEvent(digestEvent("evt_legacy", address, 1_780_000_000));
      // No time zone: the event goes to the existing (non-timezone) digest queue,
      // not the #875 scheduled buffer.
      assert.equal(result.queuedCount, 0);
      assert.equal(result.deferredCount, 1);
      assert.equal(sink.delivered.length, 0);
      assert.equal(await store.pendingDigestCount(sub.id), 0);
      assert.deepEqual(store.getDigestQueue(sub.id).map((e) => e.id), ["evt_legacy"]);

      const flushed = await dispatcher.flushDueDigests(Date.now() + 7 * 24 * 3_600_000);
      assert.equal(flushed.dueCount, 0);
    });

    it("buffers events and sends one digest at 09:00 local across the DST transition", async () => {
      const address = "GBZ...DIGEST";
      const sink = new MockSinkNotifier("email");
      const dispatcher = new NotificationDispatcher(store, fastRetry);
      dispatcher.registerNotifier(sink);

      mock.timers.enable({ apis: ["Date"], now: at("2026-03-07T15:00:00Z") });
      const sub = await store.addSubscription({
        address,
        channel: "email",
        config: { email: { email: "tz@example.com", digest: "daily_digest" } },
        eventTypes: ["claim"],
        digest: "daily_digest",
        timeZone: "America/New_York",
        digestHourLocal: 9,
      });
      assert.equal(iso(sub.nextDigestAt! * 1000), "2026-03-08T13:00:00Z");

      const queued = await dispatcher.dispatchStreamEvent(digestEvent("evt_a", address, 1_772_900_000));
      await dispatcher.dispatchStreamEvent(digestEvent("evt_b", address, 1_772_900_100));
      assert.equal(queued.queuedCount, 1);
      assert.equal(sink.delivered.length, 0);

      // One second before 09:00 EDT: nothing due.
      assert.equal((await dispatcher.flushDueDigests(at("2026-03-08T12:59:59Z"))).dueCount, 0);

      const flushed = await dispatcher.flushDueDigests(at("2026-03-08T13:00:00Z"));
      assert.equal(flushed.deliveredCount, 1);
      assert.equal(sink.delivered.length, 1);
      const sent = sink.delivered[0];
      assert.deepEqual(sent.digestEvents?.map((e) => e.id), ["evt_a", "evt_b"]);
      assert.equal(sent.idempotencyKey, `digest:${sub.id}:2026-03-08`);

      // Ticking again in the same minute does not resend.
      assert.equal((await dispatcher.flushDueDigests(at("2026-03-08T13:00:30Z"))).dueCount, 0);
      const [after] = await store.getSubscriptionsForAddress(address);
      assert.equal(iso(after.nextDigestAt! * 1000), "2026-03-09T13:00:00Z");
    });

    it("sends an overdue digest once on recovery after downtime, not a burst", async () => {
      const address = "GBZ...RESTART";
      const sink = new MockSinkNotifier("email");
      const dispatcher = new NotificationDispatcher(store, fastRetry);
      dispatcher.registerNotifier(sink);

      const sub = await store.addSubscription(
        {
          address,
          channel: "email",
          config: { email: { email: "restart@example.com", digest: "daily_digest" } },
          eventTypes: ["claim"],
          digest: "daily_digest",
          timeZone: "America/New_York",
          digestHourLocal: 9,
        },
        at("2026-06-01T12:00:00Z")
      );
      await dispatcher.dispatchStreamEvent(digestEvent("evt_down_1", address, 1_780_300_000));

      // Worker was down for three scheduled periods (06-01, 06-02, 06-03 at 13:00Z).
      const recovery = at("2026-06-03T18:00:00Z");
      const first = await dispatcher.flushDueDigests(recovery);
      assert.equal(first.dueCount, 1);
      assert.equal(sink.delivered.length, 1);
      const second = await dispatcher.flushDueDigests(recovery + 1000);
      assert.equal(second.dueCount, 0);
      assert.equal(sink.delivered.length, 1);

      const [after] = await store.getSubscriptionsForAddress(address);
      assert.equal(iso(after.lastDigestPeriodAt! * 1000), "2026-06-03T13:00:00Z");
      assert.equal(iso(after.nextDigestAt! * 1000), "2026-06-04T13:00:00Z");
      assert.equal(after.id, sub.id);

      // A clock that steps backwards (skew) never makes an old period due again.
      assert.equal((await dispatcher.flushDueDigests(at("2026-06-03T13:30:00Z"))).dueCount, 0);
    });

    it("recovery before today's hour serves the missed period and keeps today's digest", async () => {
      const address = "GBZ...EARLY";
      await store.addSubscription(
        {
          address,
          channel: "email",
          config: { email: { email: "early@example.com", digest: "daily_digest" } },
          eventTypes: ["claim"],
          digest: "daily_digest",
          timeZone: "America/New_York",
          digestHourLocal: 9,
        },
        at("2026-06-01T12:00:00Z")
      );
      const dispatcher = new NotificationDispatcher(store, fastRetry);
      dispatcher.registerNotifier(new MockSinkNotifier("email"));
      // Missed 06-01 13:00Z; recover at 06-02 05:00 local, before 09:00.
      await dispatcher.flushDueDigests(at("2026-06-02T09:00:00Z"));
      const [after] = await store.getSubscriptionsForAddress(address);
      assert.equal(iso(after.nextDigestAt! * 1000), "2026-06-02T13:00:00Z");
    });

    it("changing time zone mid-window neither duplicates nor skips the period's digest", async () => {
      const address = "GBZ...MOVER";
      const sink = new MockSinkNotifier("email");
      const dispatcher = new NotificationDispatcher(store, fastRetry);
      dispatcher.registerNotifier(sink);

      const sub = await store.addSubscription(
        {
          address,
          channel: "email",
          config: { email: { email: "mover@example.com", digest: "daily_digest" } },
          eventTypes: ["claim"],
          digest: "daily_digest",
          timeZone: "America/New_York",
          digestHourLocal: 9,
        },
        at("2026-06-01T12:00:00Z")
      );
      await dispatcher.dispatchStreamEvent(digestEvent("evt_m1", address, 1_780_310_000));
      await dispatcher.flushDueDigests(at("2026-06-01T13:00:00Z")); // 09:00 New York
      assert.equal(sink.delivered.length, 1);

      // Move west at 06:30 Los Angeles, before 09:00 LA on the same local day:
      // that day was already served, so the next digest is the following day.
      const moved = await store.updateDigestSchedule(
        sub.id,
        address,
        { timeZone: "America/Los_Angeles" },
        at("2026-06-01T13:30:00Z")
      );
      assert.equal(iso(moved!.nextDigestAt! * 1000), "2026-06-02T16:00:00Z");
      await dispatcher.dispatchStreamEvent(digestEvent("evt_m2", address, 1_780_320_000));
      assert.equal((await dispatcher.flushDueDigests(at("2026-06-01T16:00:00Z"))).dueCount, 0);
      assert.equal(sink.delivered.length, 1);

      // Move east to Tokyo: its 2026-06-02 09:00 (00:00Z) is a new, unserved period.
      const east = await store.updateDigestSchedule(
        sub.id,
        address,
        { timeZone: "Asia/Tokyo" },
        at("2026-06-01T17:00:00Z")
      );
      assert.equal(iso(east!.nextDigestAt! * 1000), "2026-06-02T00:00:00Z");
      const flushed = await dispatcher.flushDueDigests(at("2026-06-02T00:00:00Z"));
      assert.equal(flushed.deliveredCount, 1);
      assert.deepEqual(sink.delivered[1].digestEvents?.map((e) => e.id), ["evt_m2"]);

      // Clearing the zone restores per-event delivery.
      const cleared = await store.updateDigestSchedule(sub.id, address, { timeZone: null });
      assert.equal(cleared!.timeZone, undefined);
      assert.equal(cleared!.nextDigestAt, undefined);
    });

    it("keeps buffered events after a failed digest delivery", async () => {
      const address = "GBZ...FLAKY";
      const sink = new MockSinkNotifier("email");
      sink.failAttempts = 1;
      const dispatcher = new NotificationDispatcher(store, fastRetry);
      dispatcher.registerNotifier(sink);

      const sub = await store.addSubscription(
        {
          address,
          channel: "email",
          config: { email: { email: "flaky@example.com", digest: "hourly_digest" } },
          eventTypes: ["claim"],
          digest: "hourly_digest",
          timeZone: "Asia/Kolkata",
        },
        at("2026-06-01T10:05:00Z")
      );
      await dispatcher.dispatchStreamEvent(digestEvent("evt_f1", address, 1_780_308_000));
      const failed = await dispatcher.flushDueDigests(at("2026-06-01T10:30:00Z"));
      assert.equal(failed.failedCount, 1);
      assert.equal(await store.pendingDigestCount(sub.id), 1);

      const retried = await dispatcher.flushDueDigests(at("2026-06-01T11:30:00Z"));
      assert.equal(retried.deliveredCount, 1);
      assert.equal(await store.pendingDigestCount(sub.id), 0);
    });

    const scheduledSub = (address: string, nowMs: number, digest: "daily_digest" | "hourly_digest" = "daily_digest") =>
      store.addSubscription(
        {
          address,
          channel: "email",
          config: { email: { email: `${address}@example.com`, digest } },
          eventTypes: ["claim"],
          digest,
          timeZone: "America/New_York",
          digestHourLocal: 9,
        },
        nowMs
      );

    it("delivers buffered events at once when the time zone is cleared (buffer -> opt-out)", async () => {
      const address = "GBZ...OPTOUT";
      const sink = new MockSinkNotifier("email");
      const dispatcher = new NotificationDispatcher(store, fastRetry);
      dispatcher.registerNotifier(sink);
      const t0 = at("2026-06-01T12:00:00Z");
      const sub = await scheduledSub(address, t0);

      await dispatcher.dispatchStreamEvent(digestEvent("evt_o1", address, 1_780_310_000));
      await dispatcher.dispatchStreamEvent(digestEvent("evt_o2", address, 1_780_310_100));
      assert.equal(await store.pendingDigestCount(sub.id), 2);

      const cleared = await store.updateDigestSchedule(sub.id, address, { timeZone: null }, t0 + 60_000);
      assert.equal(cleared!.nextDigestAt, undefined);
      // Still buffered, and reported due immediately rather than stranded.
      assert.deepEqual((await store.findDueDigestSubscriptions(t0 + 60_000)).map((s) => s.id), [sub.id]);

      assert.equal(await dispatcher.flushPendingDigest(sub.id, t0 + 60_000), "delivered");
      assert.equal(sink.delivered.length, 1);
      assert.deepEqual(sink.delivered[0].digestEvents?.map((e) => e.id), ["evt_o1", "evt_o2"]);
      assert.match(sink.delivered[0].idempotencyKey, new RegExp(`^digest:${sub.id}:flush:[0-9a-f]{16}$`));
      assert.equal(await store.pendingDigestCount(sub.id), 0);

      // Back on the existing (non-timezone) digest queue from now on;
      // re-enabling a schedule surfaces nothing stale.
      const after = await dispatcher.dispatchStreamEvent(digestEvent("evt_o3", address, 1_780_310_200));
      assert.equal(after.queuedCount, 0);
      assert.equal(after.deferredCount, 1);
      assert.equal(sink.delivered.length, 1);
      assert.equal(await store.pendingDigestCount(sub.id), 0);
      await store.updateDigestSchedule(sub.id, address, { timeZone: "America/New_York" }, t0 + 120_000);
      assert.equal(await store.pendingDigestCount(sub.id), 0);
      assert.deepEqual(store.getDigestDropLog(), []);
    });

    it("switching to instant sends the leftover buffer on the next tick", async () => {
      const address = "GBZ...INSTANT";
      const sink = new MockSinkNotifier("email");
      const dispatcher = new NotificationDispatcher(store, fastRetry);
      dispatcher.registerNotifier(sink);
      const t0 = at("2026-06-01T12:00:00Z");
      const sub = await scheduledSub(address, t0);
      await dispatcher.dispatchStreamEvent(digestEvent("evt_i1", address, 1_780_310_000));

      await store.updateDigestSchedule(sub.id, address, { digest: "instant" }, t0 + 1_000);
      const flushed = await dispatcher.flushDueDigests(t0 + 2_000);
      assert.equal(flushed.deliveredCount, 1);
      assert.deepEqual(sink.delivered[0].digestEvents?.map((e) => e.id), ["evt_i1"]);
      assert.equal((await dispatcher.flushDueDigests(t0 + 3_000)).dueCount, 0);
    });

    it("an opt-out whose delivery fails is retried with backoff until it succeeds", async () => {
      const address = "GBZ...OPTFAIL";
      const sink = new MockSinkNotifier("email");
      sink.failAttempts = 2;
      const dispatcher = new NotificationDispatcher(store, fastRetry);
      dispatcher.registerNotifier(sink);
      const t0 = at("2026-06-01T12:00:00Z");
      const sub = await scheduledSub(address, t0);
      await dispatcher.dispatchStreamEvent(digestEvent("evt_r1", address, 1_780_310_000));
      await store.updateDigestSchedule(sub.id, address, { timeZone: null }, t0);

      assert.equal(await dispatcher.flushPendingDigest(sub.id, t0), "failed");
      assert.equal(await store.pendingDigestCount(sub.id), 1);
      let [after] = await store.getSubscriptionsForAddress(address);
      assert.equal(after.digestRetryAt, Math.floor((t0 + DIGEST_RETRY_BASE_MS) / 1000));

      // Not retried before the backoff elapses.
      assert.equal((await dispatcher.flushDueDigests(t0 + DIGEST_RETRY_BASE_MS - 1_000)).dueCount, 0);
      const second = await dispatcher.flushDueDigests(t0 + DIGEST_RETRY_BASE_MS);
      assert.equal(second.failedCount, 1);
      [after] = await store.getSubscriptionsForAddress(address);
      // Backoff doubles.
      assert.equal(after.digestRetryAt, Math.floor((t0 + 3 * DIGEST_RETRY_BASE_MS) / 1000));

      const third = await dispatcher.flushDueDigests(t0 + 3 * DIGEST_RETRY_BASE_MS);
      assert.equal(third.deliveredCount, 1);
      assert.deepEqual(sink.delivered[0].digestEvents?.map((e) => e.id), ["evt_r1"]);
      [after] = await store.getSubscriptionsForAddress(address);
      assert.equal(after.digestRetryAt, undefined);
      assert.equal(await store.pendingDigestCount(sub.id), 0);
    });

    it("retries a failed scheduled digest before the next period, keeping its idempotency key", async () => {
      const address = "GBZ...RETRYKEY";
      const sink = new MockSinkNotifier("email");
      sink.failAttempts = 1;
      const dispatcher = new NotificationDispatcher(store, fastRetry);
      dispatcher.registerNotifier(sink);
      const sub = await scheduledSub(address, at("2026-06-01T12:00:00Z"));
      await dispatcher.dispatchStreamEvent(digestEvent("evt_k1", address, 1_780_310_000));

      const fire = at("2026-06-01T13:00:00Z"); // 09:00 New York
      assert.equal((await dispatcher.flushDueDigests(fire)).failedCount, 1);
      const retried = await dispatcher.flushDueDigests(fire + DIGEST_RETRY_BASE_MS);
      assert.equal(retried.deliveredCount, 1);
      assert.equal(sink.delivered[0].idempotencyKey, `digest:${sub.id}:2026-06-01`);
      const [after] = await store.getSubscriptionsForAddress(address);
      assert.equal(iso(after.nextDigestAt! * 1000), "2026-06-02T13:00:00Z");
    });

    it("expires undeliverable buffered events with a drop record instead of losing them silently", async () => {
      const address = "GBZ...EXPIRE";
      const sink = new MockSinkNotifier("email");
      const dispatcher = new NotificationDispatcher(store, fastRetry);
      dispatcher.registerNotifier(sink);
      const t0 = at("2026-06-01T12:00:00Z");
      const sub = await scheduledSub(address, t0);
      mock.timers.enable({ apis: ["Date"], now: t0 });
      await dispatcher.dispatchStreamEvent(digestEvent("evt_x1", address, 1_780_310_000));
      // The user pauses the channel; nothing can be delivered while paused.
      await store.updateStatus(sub.id, address, "paused");

      assert.equal((await dispatcher.flushDueDigests(t0 + DIGEST_EVENT_MAX_AGE_MS)).expiredCount, 0);
      const swept = await dispatcher.flushDueDigests(t0 + DIGEST_EVENT_MAX_AGE_MS + 1);
      assert.equal(swept.expiredCount, 1);
      assert.equal(await store.pendingDigestCount(sub.id), 0);
      assert.equal(sink.delivered.length, 0);

      const log = store.getDigestDropLog();
      assert.equal(log.length, 1);
      assert.deepEqual(
        { ...log[0], at: undefined },
        { subscriptionId: sub.id, address, reason: "expired", eventIds: ["evt_x1"], at: undefined }
      );
      const [after] = await store.getSubscriptionsForAddress(address);
      assert.equal(after.droppedDigestEvents, 1);
      assert.equal(after.lastDigestDrop?.reason, "expired");
    });

    it("records buffer overflow and subscription removal drops", async () => {
      const address = "GBZ...OVERFLOW";
      const t0 = at("2026-06-01T12:00:00Z");
      const sub = await scheduledSub(address, t0);
      for (let i = 0; i <= DIGEST_BUFFER_MAX_EVENTS; i++) {
        await store.enqueueDigestEvent(sub.id, digestEvent(`evt_ov${i}`, address, 1_780_310_000 + i), t0);
      }
      assert.equal(await store.pendingDigestCount(sub.id), DIGEST_BUFFER_MAX_EVENTS);
      let log = store.getDigestDropLog();
      assert.equal(log.length, 1);
      assert.equal(log[0].reason, "buffer_overflow");
      assert.deepEqual(log[0].eventIds, ["evt_ov0"]);

      assert.equal(await store.removeSubscription(sub.id, address), true);
      log = store.getDigestDropLog();
      assert.equal(log.length, 2);
      assert.equal(log[1].reason, "subscription_removed");
      assert.equal(log[1].eventIds.length, DIGEST_BUFFER_MAX_EVENTS);
    });

    it("rejects invalid time zones at the store boundary", async () => {
      await assert.rejects(
        store.addSubscription({
          address: "GBZ...BAD",
          channel: "email",
          config: { email: { email: "bad@example.com", digest: "daily_digest" } },
          eventTypes: ["claim"],
          digest: "daily_digest",
          timeZone: "Not/AZone",
        }),
        RangeError
      );
    });
  });
});
