/**
 * Unit tests for lib/stream-share.ts — read-only public stream share links
 * (issue #906). Runs in Node's built-in test runner:
 *
 *   node --experimental-strip-types --test lib/stream-share.test.ts
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  buildPublicStreamMetadata,
  checkPublicShareTarget,
  computePublicStreamMetrics,
  decodePublicStreamRef,
  encodePublicStreamRef,
  truncateAddress,
} from "./stream-share.ts";

const SAMPLE_CONTRACT = "CAAP5FRQLPBOHD3CH7XMD4JY4WAX5PP3HNRWZP6Y3LZJZ4RQAB4D";
const SENDER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const RECIPIENT = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBX7A";

describe("encodePublicStreamRef / decodePublicStreamRef", () => {
  it("round-trips network, stream id, and optional contract hint", () => {
    const refWithContract = encodePublicStreamRef({
      network: "testnet",
      streamId: "42",
      contractId: SAMPLE_CONTRACT,
    });
    assert.equal(refWithContract, "testnet-42-CAAP5F");
    assert.deepEqual(decodePublicStreamRef(refWithContract), {
      network: "testnet",
      streamId: "42",
      contractHint: "CAAP5F",
    });

    const refNoContract = encodePublicStreamRef({
      network: "public",
      streamId: "0",
      contractId: "",
    });
    assert.equal(refNoContract, "public-0");
    assert.deepEqual(decodePublicStreamRef(refNoContract), {
      network: "public",
      streamId: "0",
    });
  });

  it("handles u64 boundary stream ids", () => {
    const maxU64 = "18446744073709551615";
    const encoded = encodePublicStreamRef({
      network: "public",
      streamId: maxU64,
      contractId: "",
    });
    assert.equal(encoded, `public-${maxU64}`);
    assert.deepEqual(decodePublicStreamRef(encoded), {
      network: "public",
      streamId: maxU64,
    });
  });

  it("rejects malformed references, unknown networks, and out-of-range ids", () => {
    const badInputs = [
      "",
      "   ",
      "42",
      "futurenet-42",
      "mainnet-42",
      "testnet-",
      "testnet-abc",
      "testnet--1",
      "testnet-01",
      "testnet-18446744073709551616",
      "testnet-42-BAD",
      "testnet-42-GAAP5F",
      "testnet-42-CAAP5F-extra",
      " testnet-42 ",
    ];
    for (const input of badInputs) {
      assert.equal(decodePublicStreamRef(input), null, `expected null for "${input}"`);
    }
  });
});

describe("checkPublicShareTarget", () => {
  it("allows matching network and contract prefix", () => {
    const decoded = decodePublicStreamRef("testnet-7-CAAP5F");
    assert.ok(decoded);
    assert.deepEqual(
      checkPublicShareTarget(decoded, "testnet", SAMPLE_CONTRACT),
      { ok: true }
    );
  });

  it("rejects a testnet link opened on a public deployment (and vice versa)", () => {
    const testnetRef = decodePublicStreamRef("testnet-7");
    assert.ok(testnetRef);
    const res = checkPublicShareTarget(testnetRef, "public", SAMPLE_CONTRACT);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "wrong-network");
      assert.equal(res.linkNetwork, "testnet");
      assert.equal(res.appNetwork, "public");
    }
  });

  it("rejects a mismatched contract prefix on the same network", () => {
    const decoded = decodePublicStreamRef("testnet-7-CZZZZZ");
    assert.ok(decoded);
    const res = checkPublicShareTarget(decoded, "testnet", SAMPLE_CONTRACT);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "wrong-contract");
    }
  });
});

describe("buildPublicStreamMetadata", () => {
  it("describes the stream generically without leaking amounts or addresses", () => {
    const meta = buildPublicStreamMetadata("testnet-42-CAAP5F");
    assert.match(meta.title, /Stream #42/);
    assert.match(meta.title, /Testnet/);
    assert.equal(meta.openGraph.title, meta.title);
    assert.equal(meta.twitter.card, "summary");
    // No Stellar account addresses (56-char G...) or amounts.
    assert.doesNotMatch(meta.title, /G[A-Z2-7]{55}/);
    assert.doesNotMatch(meta.description, /G[A-Z2-7]{55}/);
    assert.doesNotMatch(meta.description, /XLM|USDC|\$/);

    const fallback = buildPublicStreamMetadata("invalid-ref");
    assert.match(fallback.title, /Shared Stream/);
  });
});

describe("computePublicStreamMetrics", () => {
  it("computes live accrual accurately for an active stream", () => {
    const metrics = computePublicStreamMetrics(
      {
        id: "1",
        sender: SENDER,
        recipient: RECIPIENT,
        token: SAMPLE_CONTRACT,
        deposit: "1000000000", // 100 XLM
        withdrawn: "200000000", // 20 XLM
        startTime: 1_000,
        endTime: 2_000,
        cancelable: true,
        status: "Active",
      },
      1_500 // 50% elapsed
    );

    assert.equal(metrics.streamed, 500_000_000n);
    assert.equal(metrics.claimed, 200_000_000n);
    assert.equal(metrics.unclaimed, 300_000_000n);
    assert.equal(metrics.remaining, 500_000_000n);
    assert.equal(metrics.progressPercent, 50);
    assert.equal(metrics.isTerminal, false);
  });

  it("reflects terminal status and final amounts for Completed and Cancelled streams", () => {
    const completed = computePublicStreamMetrics(
      {
        id: "2",
        sender: SENDER,
        recipient: RECIPIENT,
        token: SAMPLE_CONTRACT,
        deposit: "1000",
        withdrawn: "1000",
        startTime: 100,
        endTime: 200,
        cancelable: false,
        status: "Completed",
      },
      500
    );
    assert.equal(completed.isTerminal, true);
    assert.equal(completed.streamed, 1000n);
    assert.equal(completed.remaining, 0n);
    assert.equal(completed.unclaimed, 0n);
    assert.equal(completed.progressPercent, 100);

    const cancelled = computePublicStreamMetrics(
      {
        id: "3",
        sender: SENDER,
        recipient: RECIPIENT,
        token: SAMPLE_CONTRACT,
        deposit: "1000",
        withdrawn: "350",
        startTime: 100,
        endTime: 200,
        cancelable: true,
        status: "Cancelled",
      },
      500
    );
    assert.equal(cancelled.isTerminal, true);
    assert.equal(cancelled.streamed, 350n);
    assert.equal(cancelled.claimed, 350n);
    assert.equal(cancelled.remaining, 0n);
    assert.equal(cancelled.unclaimed, 0n);
  });

  it("keeps very large BigInt deposits exact without float precision loss", () => {
    const hugeDeposit = "90071992547409933000000"; // > 2^53
    const metrics = computePublicStreamMetrics(
      {
        id: "99",
        sender: SENDER,
        recipient: RECIPIENT,
        token: SAMPLE_CONTRACT,
        deposit: hugeDeposit,
        withdrawn: "0",
        startTime: 0,
        endTime: 100_000_000,
        cancelable: true,
        status: "Active",
      },
      50_000_000
    );
    assert.equal(metrics.streamed, BigInt(hugeDeposit) / 2n);
    assert.equal(metrics.remaining, BigInt(hugeDeposit) - metrics.streamed);
  });

  it("truncates long addresses while keeping short strings intact", () => {
    const short = truncateAddress(SENDER);
    assert.ok(short.startsWith("GAAAAA"));
    assert.ok(short.endsWith("AAAWHF"));
    assert.ok(short.length < SENDER.length);
    assert.equal(truncateAddress("SHORT"), "SHORT");
  });
});
