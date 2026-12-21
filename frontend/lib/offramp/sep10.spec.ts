// @signing-scope test-only reason="mock anchor and wallet sign throwaway SEP-10 challenge fixtures with random keypairs"
import { describe, expect, it, vi } from "vitest";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";

import {
  Sep10AuthClient,
  Sep10Error,
  verifySep10Challenge,
  type Sep10Discovery,
} from "./sep10.ts";

const HOME_DOMAIN = "anchor.example.test";
const ENDPOINT = "https://anchor.example.test/auth";
const NOW_MS = 1_800_000_000_000;
const NOW_S = Math.floor(NOW_MS / 1000);

const anchorKey = Keypair.random();
const clientKey = Keypair.random();
const discovery: Sep10Discovery = {
  homeDomain: HOME_DOMAIN,
  webAuthEndpoint: ENDPOINT,
  signingKey: anchorKey.publicKey(),
};

interface ChallengeOverrides {
  sourceKey?: Keypair;
  sequence?: string;
  timeBounds?: { minTime: number; maxTime: number } | null;
  opName?: string;
  opSource?: string;
  nonce?: string;
  signWith?: Keypair | null;
  extraOps?: Array<ReturnType<typeof Operation.manageData> | ReturnType<typeof Operation.payment>>;
  passphrase?: string;
}

function buildChallenge(overrides: ChallengeOverrides = {}, nowS: number = NOW_S): string {
  const sourceKey = overrides.sourceKey ?? anchorKey;
  const builder = new TransactionBuilder(
    new Account(sourceKey.publicKey(), overrides.sequence ?? "-1"),
    { fee: "100", networkPassphrase: overrides.passphrase ?? Networks.TESTNET }
  ).addOperation(
    Operation.manageData({
      name: overrides.opName ?? `${HOME_DOMAIN} auth`,
      value:
        overrides.nonce ?? Buffer.alloc(48, 7).toString("base64"),
      source: overrides.opSource ?? clientKey.publicKey(),
    })
  );
  for (const op of overrides.extraOps ?? []) builder.addOperation(op);
  const bounds =
    overrides.timeBounds === undefined
      ? { minTime: nowS - 60, maxTime: nowS + 600 }
      : overrides.timeBounds;
  if (bounds) builder.setTimebounds(bounds.minTime, bounds.maxTime);
  else builder.setTimeout(0);
  const tx = builder.build();
  const signWith = overrides.signWith === undefined ? anchorKey : overrides.signWith;
  if (signWith) tx.sign(signWith);
  return tx.toXDR();
}

function makeJwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}.signature`;
}

interface MockAnchorOptions {
  challengeXdr?: string | (() => string);
  declaredPassphrase?: string;
  tokenClaims?: Record<string, unknown> | (() => Record<string, unknown>);
  postStatus?: number;
}

function makeClient(
  anchor: MockAnchorOptions = {},
  clientOverrides: Partial<ConstructorParameters<typeof Sep10AuthClient>[0]> = {}
) {
  let nowMs = NOW_MS;
  const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
  let authCount = 0;
  const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({
      url: input,
      method,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    if (input.startsWith(ENDPOINT) && method === "GET") {
      const xdr =
        typeof anchor.challengeXdr === "function"
          ? anchor.challengeXdr()
          : anchor.challengeXdr ?? buildChallenge({}, Math.floor(nowMs / 1000));
      return Response.json({
        transaction: xdr,
        network_passphrase: anchor.declaredPassphrase ?? Networks.TESTNET,
      });
    }
    if (input === ENDPOINT && method === "POST") {
      authCount += 1;
      if (anchor.postStatus && anchor.postStatus !== 200) {
        return Response.json(
          { error: "anchor-internal-detail-must-not-leak" },
          { status: anchor.postStatus }
        );
      }
      const claims =
        typeof anchor.tokenClaims === "function"
          ? anchor.tokenClaims()
          : anchor.tokenClaims ?? {
              sub: clientKey.publicKey(),
              exp: Math.floor(nowMs / 1000) + 3600,
            };
      return Response.json({ token: makeJwt(claims) });
    }
    throw new Error(`unexpected fetch ${method} ${input}`);
  });
  const signer = {
    signTransaction: vi.fn(async (xdr: string, passphrase: string) => {
      const tx = TransactionBuilder.fromXDR(xdr, passphrase) as Transaction;
      tx.sign(clientKey);
      return tx.toXDR();
    }),
  };
  const client = new Sep10AuthClient({
    discovery,
    signer,
    account: clientKey.publicKey(),
    expectedNetworkPassphrase: Networks.TESTNET,
    fetchFn: fetchFn as typeof fetch,
    now: () => nowMs,
    ...clientOverrides,
  });
  return {
    client,
    signer,
    calls,
    authCount: () => authCount,
    setNow: (ms: number) => {
      nowMs = ms;
    },
  };
}

describe("SEP-10 challenge verification", () => {
  it("accepts a valid challenge with a web_auth_domain operation", () => {
    const xdr = buildChallenge({
      extraOps: [
        Operation.manageData({
          name: "web_auth_domain",
          value: "anchor.example.test",
          source: anchorKey.publicKey(),
        }),
      ],
    });
    const verified = verifySep10Challenge({
      challengeXdr: xdr,
      declaredNetworkPassphrase: Networks.TESTNET,
      expectedNetworkPassphrase: Networks.TESTNET,
      discovery,
      account: clientKey.publicKey(),
      nowSeconds: NOW_S,
    });
    expect(verified.nonce).toHaveLength(64);
    expect(verified.maxTime).toBe(NOW_S + 600);
  });

  const tamperCases: Array<[string, ChallengeOverrides, string]> = [
    ["wrong source", { sourceKey: Keypair.random() }, "source_is_not_signing_key"],
    ["non-zero sequence", { sequence: "41" }, "non_zero_sequence"],
    ["missing time bounds", { timeBounds: null }, "insane_time_bounds"],
    [
      "expired time bounds",
      { timeBounds: { minTime: NOW_S - 1200, maxTime: NOW_S - 600 } },
      "max_time_in_past",
    ],
    ["wrong manageData name", { opName: "evil.example auth" }, "wrong_manage_data_name"],
    [
      "manageData sourced from someone else",
      { opSource: Keypair.random().publicKey() },
      "first_operation_source_is_not_account",
    ],
    ["malformed nonce", { nonce: "not-a-nonce" }, "malformed_nonce"],
    ["unsigned by anchor", { signWith: null }, "missing_anchor_signature"],
    [
      "payment as subsequent operation",
      {
        extraOps: [
          Operation.payment({
            destination: clientKey.publicKey(),
            asset: Asset.native(),
            amount: "1",
            source: anchorKey.publicKey(),
          }),
        ],
      },
      "subsequent_operation_not_manage_data",
    ],
  ];

  it.each(tamperCases)("rejects tampered challenge: %s", (_name, overrides, reason) => {
    expect(() =>
      verifySep10Challenge({
        challengeXdr: buildChallenge(overrides),
        declaredNetworkPassphrase: Networks.TESTNET,
        expectedNetworkPassphrase: Networks.TESTNET,
        discovery,
        account: clientKey.publicKey(),
        nowSeconds: NOW_S,
      })
    ).toThrowError(expect.objectContaining({ reason }));
  });

  it("rejects a wrong-network challenge as network_mismatch", () => {
    expect(() =>
      verifySep10Challenge({
        challengeXdr: buildChallenge({ passphrase: Networks.PUBLIC }),
        declaredNetworkPassphrase: Networks.PUBLIC,
        expectedNetworkPassphrase: Networks.TESTNET,
        discovery,
        account: clientKey.publicKey(),
        nowSeconds: NOW_S,
      })
    ).toThrowError(expect.objectContaining({ code: "network_mismatch" }));
  });
});

describe("Sep10AuthClient", () => {
  it("verifies, signs via the wallet adapter, exchanges, and caches the JWT", async () => {
    const { client, signer, calls, authCount } = makeClient();
    const token = await client.getToken();
    expect(token.split(".")).toHaveLength(3);
    expect(signer.signTransaction).toHaveBeenCalledTimes(1);
    expect(authCount()).toBe(1);
    // Challenge request carries the account; the token never rides a URL.
    expect(calls[0].url).toContain(`account=${clientKey.publicKey()}`);
    expect(calls.every((call) => !call.url.includes(token))).toBe(true);

    const again = await client.getToken();
    expect(again).toBe(token);
    expect(authCount()).toBe(1);
  });

  it("rejects tampered challenges before any signing prompt", async () => {
    const { client, signer } = makeClient({
      challengeXdr: buildChallenge({ sourceKey: Keypair.random() }),
    });
    await expect(client.getToken()).rejects.toMatchObject({
      code: "challenge_invalid",
    });
    expect(signer.signTransaction).not.toHaveBeenCalled();
  });

  it("expired JWT triggers exactly one re-auth under concurrent callers", async () => {
    const { client, authCount, setNow } = makeClient();
    await client.getToken();
    expect(authCount()).toBe(1);
    setNow(NOW_MS + 3601_000);
    const tokens = await Promise.all([
      client.getToken(),
      client.getToken(),
      client.getToken(),
    ]);
    expect(new Set(tokens).size).toBe(1);
    expect(authCount()).toBe(2);
  });

  it("401 refresh is single-flight under concurrent authenticated requests", async () => {
    let protectedCalls = 0;
    const base = makeClient({
      tokenClaims: () => ({
        sub: clientKey.publicKey(),
        exp: NOW_S + 3600,
        jti: String(Math.random()),
      }),
    });
    // Wrap fetch: protected endpoint 401s for the first token only.
    const seenAuth = new Set<string>();
    const client = new Sep10AuthClient({
      discovery,
      signer: base.signer,
      account: clientKey.publicKey(),
      expectedNetworkPassphrase: Networks.TESTNET,
      now: () => NOW_MS,
      fetchFn: (async (input: string, init?: RequestInit) => {
        if (input === "https://anchor.example.test/sep24/transaction") {
          protectedCalls += 1;
          const auth = (init?.headers as Record<string, string>).Authorization;
          if (!seenAuth.has(auth)) {
            seenAuth.add(auth);
            if (seenAuth.size === 1) {
              return Response.json({ error: "expired" }, { status: 401 });
            }
          }
          return Response.json({ ok: true });
        }
        // Delegate auth endpoints to a fresh mock via the base client path.
        return authFetch(input, init);
      }) as typeof fetch,
    });
    let posts = 0;
    async function authFetch(input: string, init?: RequestInit) {
      if ((init?.method ?? "GET") === "GET") {
        return Response.json({
          transaction: buildChallenge(),
          network_passphrase: Networks.TESTNET,
        });
      }
      posts += 1;
      return Response.json({
        token: makeJwt({
          sub: clientKey.publicKey(),
          exp: NOW_S + 3600,
          jti: `token-${posts}`,
        }),
      });
    }

    const results = await Promise.all([
      client.fetchWithAuth("https://anchor.example.test/sep24/transaction"),
      client.fetchWithAuth("https://anchor.example.test/sep24/transaction"),
      client.fetchWithAuth("https://anchor.example.test/sep24/transaction"),
    ]);
    expect(results.every((res) => res.status === 200)).toBe(true);
    expect(posts).toBe(2); // initial auth + exactly one refresh
    expect(protectedCalls).toBeGreaterThanOrEqual(4);
  });

  it("account switch invalidates the cached token", async () => {
    const otherKey = Keypair.random();
    let account = clientKey.publicKey();
    const { client, authCount } = makeClient(
      {
        challengeXdr: () =>
          buildChallenge({ opSource: account }),
        tokenClaims: () => ({ sub: account, exp: NOW_S + 3600 }),
      },
      { account: () => account }
    );
    await client.getToken();
    account = otherKey.publicKey();
    await client.getToken();
    expect(authCount()).toBe(2);
  });

  it("applies a conservative local TTL when the JWT has no exp claim", async () => {
    const { client, authCount, setNow } = makeClient({
      tokenClaims: { sub: clientKey.publicKey() },
    });
    await client.getToken();
    setNow(NOW_MS + 14 * 60_000);
    await client.getToken();
    expect(authCount()).toBe(1);
    setNow(NOW_MS + 16 * 60_000);
    await client.getToken();
    expect(authCount()).toBe(2);
  });

  it("recovers from SIGNING_KEY rotation by refreshing discovery once", async () => {
    const rotatedKey = Keypair.random();
    let discoveryCalls = 0;
    const { client, signer } = makeClient(
      {
        challengeXdr: () =>
          buildChallenge({ sourceKey: rotatedKey, signWith: rotatedKey }),
      },
      {
        discovery: async () => {
          discoveryCalls += 1;
          return discoveryCalls === 1
            ? discovery
            : { ...discovery, signingKey: rotatedKey.publicKey() };
        },
      }
    );
    const token = await client.getToken();
    expect(token.split(".")).toHaveLength(3);
    expect(discoveryCalls).toBe(2);
    expect(signer.signTransaction).toHaveBeenCalledTimes(1);
  });

  it("rejects contract accounts with a typed error and never signs", async () => {
    const { client, signer } = makeClient(
      {},
      { account: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM" }
    );
    await expect(client.getToken()).rejects.toMatchObject({
      code: "unsupported_account",
    });
    expect(signer.signTransaction).not.toHaveBeenCalled();
  });

  it("maps wallet rejection to signing_rejected", async () => {
    const { client } = makeClient(
      {},
      {
        signer: {
          signTransaction: async () => {
            throw new Error("user declined");
          },
        },
      }
    );
    await expect(client.getToken()).rejects.toMatchObject({
      code: "signing_rejected",
    });
  });

  it("anchor rejection does not leak anchor internals in the user message", async () => {
    const { client } = makeClient({ postStatus: 400 });
    const err = await client.getToken().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Sep10Error);
    const typed = err as Sep10Error;
    expect(typed.code).toBe("anchor_rejected");
    expect(typed.userMessage).not.toContain("anchor-internal-detail");
    expect(typed.message).not.toContain("anchor-internal-detail");
  });

  it("never writes the token to web storage", async () => {
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { setItem, getItem: vi.fn() });
    vi.stubGlobal("sessionStorage", { setItem, getItem: vi.fn() });
    try {
      const { client } = makeClient();
      await client.getToken();
      expect(setItem).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
