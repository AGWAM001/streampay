import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  EmailNotifier,
  TelegramNotifier,
  WebhookNotifier,
  WebPushNotifier,
  type FetchFunction,
} from "./notifiers.ts";
import type { OutgoingNotification } from "./types.ts";

const notification: OutgoingNotification = {
  id: "notification-1",
  idempotencyKey: "threshold-rule-1",
  subscriptionId: "subscription-1",
  address: "GTEST",
  channel: "webhook",
  event: {
    id: "claim-threshold-1",
    type: "claim",
    address: "GTEST",
    timestamp: 1_800_000_000,
    payload: {
      streamId: "threshold-rule-1",
      sender: "GTEST",
      recipient: "GTEST",
      token: "CTEST",
      deposit: "100",
      amount: "125",
      claimThreshold: {
        threshold: "100",
        claimable: "125",
        claimUrl: "https://streampay.example/address/GTEST",
      },
    },
  },
  config: {
    webhook: { url: "https://example.test/hook", secret: "secret" },
    email: { email: "alerts@example.test", digest: "instant" },
    telegram: { chatId: "123" },
    web_push: {
      endpoint: "https://push.example.test/endpoint",
      keys: { p256dh: "p256dh", auth: "auth" },
    },
  },
  attempt: 0,
  createdAt: 1_800_000_000,
};

describe("claim threshold notification details", () => {
  it("includes the asset, crossed value, and claim link in webhook payloads", async () => {
    let payload: Record<string, unknown> | undefined;
    const fetcher: FetchFunction = async (_url, init) => {
      payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(null, { status: 200 });
    };
    const notifier = new WebhookNotifier(fetcher);

    await notifier.deliver(notification);

    const data = payload?.data as Record<string, unknown>;
    const threshold = data.claimThreshold as Record<string, unknown>;
    assert.equal(data.token, "CTEST");
    assert.equal(threshold.threshold, "100");
    assert.equal(threshold.claimable, "125");
    assert.equal(threshold.claimUrl, "https://streampay.example/address/GTEST");
  });

  it("includes threshold details in email and Telegram messages", async () => {
    const messages: string[] = [];
    const email = new EmailNotifier({
      send: async (_to, subject, body) => {
        messages.push(`${subject}\n${body}`);
        return { ok: true };
      },
    });
    const telegram = new TelegramNotifier({
      sendMessage: async (_chatId, text) => {
        messages.push(text);
        return { ok: true };
      },
    });

    await email.deliver({ ...notification, channel: "email" });
    await telegram.deliver({ ...notification, channel: "telegram" });

    for (const body of messages) {
      assert.match(body, /CTEST/);
      assert.match(body, /100/);
      assert.match(body, /125/);
      assert.match(body, /https:\/\/streampay\.example\/address\/GTEST/);
    }
  });

  it("includes threshold details in web push notifications", async () => {
    let payload: Record<string, unknown> | undefined;
    const notifier = new WebPushNotifier({
      sendPush: async (_subscription, body) => {
        payload = JSON.parse(body) as Record<string, unknown>;
        return { ok: true, statusCode: 201 };
      },
    });

    await notifier.deliver({ ...notification, channel: "web_push" });

    assert.equal(payload?.asset, "CTEST");
    assert.equal(payload?.threshold, "100");
    assert.equal(payload?.claimable, "125");
    assert.equal(payload?.claimUrl, "https://streampay.example/address/GTEST");
  });
});
