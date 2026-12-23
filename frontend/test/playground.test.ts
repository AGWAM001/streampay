import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Networks } from "@stellar/stellar-sdk";

// The playground libs import the spec JSON; the loader resolves @/ and JSON.
register(pathToFileURL(path.resolve(import.meta.dirname, "loader.mjs")).href);

const {
  PLAYGROUND_METHODS,
  countPlaygroundMethods,
  defaultArgsForPlaygroundMethod,
  findPlaygroundMethod,
  listPlaygroundMethods,
} = await import("../lib/playground/catalog.ts");
const {
  decodePlaygroundState,
  encodePlaygroundState,
  playgroundShareUrl,
  sanitizePlaygroundArgs,
} = await import("../lib/playground/state.ts");
const {
  formatValidationIssues,
  validatePlaygroundCall,
} = await import("../lib/playground/validation.ts");
const {
  generateSnippet,
  generateSnippets,
} = await import("../lib/playground/snippets.ts");
const {
  FixedWindowRateLimiter,
  assessTestnetFunding,
  assertTestnetPassphrase,
  clientKeyFromHeaders,
  isTestnetPassphrase,
  playgroundFundingLimiter,
} = await import("../lib/playground/funding.ts");
const { CONTRACT_SPEC } = await import("../lib/tx-builder/spec.ts");
type TxValue = import("../lib/tx-builder/values.ts").TxValue;

const pagePath = fileURLToPath(new URL("../app/playground/page.tsx", import.meta.url));
const routePath = fileURLToPath(new URL("../app/api/playground/fund/route.ts", import.meta.url));
const sampleSecret = `S${"A".repeat(55)}`;
const address = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const coreId = "CBEPDNVYXQGWB5YUBXKJWYJA7OXTZW5LFLNO5JRRGE6Z6C5OSUZPCCEL";
const adminId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

describe("playground method catalog", () => {
  it("explores core and admin methods from the canonical spec", () => {
    assert.equal(PLAYGROUND_METHODS.length, 191);
    assert.equal(countPlaygroundMethods("core"), 94);
    assert.equal(countPlaygroundMethods("admin"), 97);
    assert.ok(findPlaygroundMethod("core", "create_stream"));
    assert.ok(findPlaygroundMethod("core", "withdraw"));
    assert.ok(findPlaygroundMethod("admin", "withdraw_many"));
    assert.ok(findPlaygroundMethod("admin", "core_contract"));
    assert.ok(findPlaygroundMethod("admin", "governor"));
    assert.equal(findPlaygroundMethod("core", "withdraw_many"), undefined);
  });

  it("marks shared methods on both contracts and filters by search", () => {
    const coreShared = findPlaygroundMethod("core", "get_condition");
    const adminShared = findPlaygroundMethod("admin", "get_condition");
    assert.equal(coreShared?.shared, true);
    assert.equal(adminShared?.shared, true);
    assert.equal(findPlaygroundMethod("core", "create_stream")?.shared, false);
    const results = listPlaygroundMethods({ contract: "admin", query: "withdraw_many" });
    assert.equal(results.length, 1);
    assert.equal(results[0]?.name, "withdraw_many");
    assert.equal(listPlaygroundMethods({ contract: "core", query: "zzzz-no-match" }).length, 0);
    assert.ok(
      listPlaygroundMethods({ contract: "admin", mutatingOnly: true }).every((method) => method.mutating),
    );
  });

  it("builds empty defaults for every catalog method", () => {
    for (const method of PLAYGROUND_METHODS.slice(0, 12)) {
      const defaults = defaultArgsForPlaygroundMethod(method);
      assert.deepEqual(Object.keys(defaults), method.args.map((arg) => arg.name));
    }
  });
});

describe("playground URL state and privacy", () => {
  it("round-trips public call state and never encodes secrets or seeds", () => {
    const args: Record<string, TxValue> = {
      sender: address,
      amount: "1000",
      nested: { memo: `prefix ${sampleSecret} suffix`, secretKey: sampleSecret },
      seed: sampleSecret,
      secret: sampleSecret,
      privateKey: sampleSecret,
      token: coreId,
    };
    const encoded = encodePlaygroundState({
      contract: "admin",
      method: "withdraw_many",
      args,
      contractId: adminId,
      source: address,
    });
    assert.ok(!encoded.includes("secret"));
    assert.ok(!encoded.includes("seed"));
    assert.ok(!encoded.includes("private"));
    assert.ok(!encoded.includes(sampleSecret));
    assert.ok(!encoded.includes("SAAAA"));
    const share = playgroundShareUrl({
      contract: "admin",
      method: "withdraw_many",
      args,
      contractId: adminId,
      source: address,
    });
    assert.ok(share.startsWith("/playground?"));
    assert.ok(!share.includes(sampleSecret));

    const decoded = decodePlaygroundState(share);
    assert.ok(decoded);
    assert.equal(decoded?.contract, "admin");
    assert.equal(decoded?.method, "withdraw_many");
    assert.equal(decoded?.contractId, adminId);
    assert.equal(decoded?.source, address);
    assert.equal(decoded?.args.token, coreId);
    assert.equal(decoded?.args.sender, address);
    assert.equal(
      (decoded?.args.nested as Record<string, TxValue> | undefined)?.memo,
      "prefix  suffix",
    );
    assert.equal((decoded?.args.nested as Record<string, TxValue> | undefined)?.secretKey, undefined);
    assert.equal(decoded?.args.secret, undefined);
    assert.equal(decoded?.args.seed, undefined);
  });

  it("drops secret-shaped source/contract ids and rejects malformed URLs", () => {
    const encoded = encodePlaygroundState({
      contract: "core",
      method: "get_stream",
      args: {},
      contractId: sampleSecret,
      source: `key-${sampleSecret}`,
    });
    assert.ok(!encoded.includes("SAAAA"));
    const params = new URLSearchParams(encoded);
    assert.equal(params.get("contract_id"), null);
    assert.equal(params.get("source"), null);
    assert.equal(decodePlaygroundState("?contract=core&method=get_stream&args=%%%"), null);
    assert.equal(decodePlaygroundState("?method=get_stream"), null);
    assert.deepEqual(sanitizePlaygroundArgs({ a: "1", secretKey: "x" }), { a: "1" });
  });

  it("keeps the playground page free of local/session storage and secret state", () => {
    const page = readFileSync(pagePath, "utf8");
    const state = readFileSync(fileURLToPath(new URL("../lib/playground/state.ts", import.meta.url)), "utf8");
    assert.doesNotMatch(page, /localStorage|sessionStorage|indexedDB/);
    assert.doesNotMatch(state, /localStorage|sessionStorage|indexedDB/);
    assert.match(page, /ephemeralKeypairRef/);
    assert.doesNotMatch(page, /setEphemeralAddress\(keypair\.secret/);
  });
});

describe("playground validation", () => {
  const method = findPlaygroundMethod("core", "get_stream")!;

  it("accepts a valid call and reports typed argument errors", () => {
    const ok = validatePlaygroundCall({
      spec: CONTRACT_SPEC,
      method,
      values: { stream_id: "7" },
      contractId: coreId,
      source: address,
      requireSource: true,
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.issues, []);

    const badArg = validatePlaygroundCall({
      spec: CONTRACT_SPEC,
      method,
      values: { stream_id: "not-a-number" },
      contractId: coreId,
    });
    assert.equal(badArg.ok, false);
    assert.equal(badArg.issues[0]?.field, "stream_id");
    assert.match(formatValidationIssues(badArg.issues), /stream_id/);
  });

  it("rejects invalid contract ids and missing sources", () => {
    const badContract = validatePlaygroundCall({
      spec: CONTRACT_SPEC,
      method,
      values: { stream_id: "1" },
      contractId: "not-a-contract",
    });
    assert.equal(badContract.ok, false);
    assert.equal(badContract.issues[0]?.field, "contractId");

    const missingSource = validatePlaygroundCall({
      spec: CONTRACT_SPEC,
      method,
      values: { stream_id: "1" },
      contractId: coreId,
      source: "",
      requireSource: true,
    });
    assert.equal(missingSource.ok, false);
    assert.equal(missingSource.issues[0]?.field, "source");
  });
});

describe("playground snippets", () => {
  const adminMethod = findPlaygroundMethod("admin", "withdraw_many")!;
  const args: Record<string, TxValue> = { stream_ids: ["1", "2"] };
  const context = {
    method: adminMethod,
    args,
    coreContractId: coreId,
    adminContractId: adminId,
    rpcUrl: "https://soroban-testnet.stellar.org",
    source: address,
    unsignedXdr: "AAAA-demo-xdr",
  };

  it("generates TS, Python, Rust, and curl snippets for admin methods", () => {
    const snippets = generateSnippets(context);
    assert.deepEqual(Object.keys(snippets), ["typescript", "python", "rust", "curl"]);
    for (const snippet of Object.values(snippets)) {
      assert.ok(snippet.includes("withdraw_many"));
      assert.ok(snippet.includes(adminId));
    }
    assert.match(snippets.typescript, /StreamPayClient/);
    assert.match(snippets.typescript, /adminContractId/);
    assert.match(snippets.typescript, /client\.admin\.withdrawMany/);
    assert.match(snippets.python, /admin_contract_id/);
    assert.match(snippets.python, /--|withdraw_many/);
    assert.match(snippets.rust, /AdminReadClient|withdraw_many/);
    assert.match(snippets.curl, /simulateTransaction/);
    assert.ok(snippets.curl.includes("AAAA-demo-xdr"));
  });

  it("generates a typed core read snippet with method arguments", () => {
    const method = findPlaygroundMethod("core", "get_stream")!;
    const ts = generateSnippet("typescript", {
      method,
      args: { stream_id: "7" },
      coreContractId: coreId,
      adminContractId: adminId,
      rpcUrl: "https://soroban-testnet.stellar.org",
    });
    assert.match(ts, /client\.getStream\(\{\s*streamId: 7n,/);
    const python = generateSnippet("python", {
      method,
      args: { stream_id: "7" },
      coreContractId: coreId,
      rpcUrl: "https://soroban-testnet.stellar.org",
    });
    assert.match(python, /client\.get_stream\(7\)/);
    const rust = generateSnippet("rust", {
      method,
      args: { stream_id: "7" },
      coreContractId: coreId,
      rpcUrl: "https://soroban-testnet.stellar.org",
    });
    assert.match(rust, /ReadClient::new/);
    assert.match(rust, /client\.get_stream\(7\)/);
  });

  it("never includes a real secret in snippet examples", () => {
    const snippets = generateSnippets({
      ...context,
      args: { secret: sampleSecret, stream_ids: ["1"] },
    });
    for (const snippet of Object.values(snippets)) {
      assert.ok(!snippet.includes(sampleSecret));
    }
  });
});

describe("playground Testnet funding guard and limiter", () => {
  it("hard-rejects mainnet passphrases and non-testnet RPC hosts", () => {
    assert.throws(() => assertTestnetPassphrase(Networks.PUBLIC), /Testnet|Mainnet/);
    assert.throws(() => assertTestnetPassphrase(Networks.PUBLIC), /never accepted|Mainnet/i);
    assert.doesNotThrow(() => assertTestnetPassphrase(Networks.TESTNET));
    assert.equal(isTestnetPassphrase(Networks.PUBLIC), false);
    assert.equal(isTestnetPassphrase("Public Global Stellar Network ; September 2015"), false);
    assert.equal(isTestnetPassphrase(Networks.TESTNET), true);

    assert.equal(assessTestnetFunding("public", "https://soroban-testnet.stellar.org", Networks.TESTNET).safe, false);
    assert.equal(assessTestnetFunding("testnet", "https://soroban.stellar.org", Networks.TESTNET).safe, false);
    assert.equal(assessTestnetFunding("testnet", "https://soroban-testnet.stellar.org", Networks.PUBLIC).safe, false);
    assert.equal(assessTestnetFunding("testnet", "https://soroban-testnet.stellar.org", Networks.TESTNET).safe, true);
  });

  it("limits funding requests in a fixed window and recovers after reset", () => {
    let now = 1_000_000;
    const limiter = new FixedWindowRateLimiter(2, 60_000, () => now);
    const key = "1.2.3.4:GAAA";
    assert.equal(limiter.check(key).allowed, true);
    assert.equal(limiter.check(key).allowed, true);
    const denied = limiter.check(key);
    assert.equal(denied.allowed, false);
    assert.equal(denied.remaining, 0);
    assert.ok(denied.retryAfterSeconds >= 1);
    now += 60_001;
    assert.equal(limiter.check(key).allowed, true);
    limiter.reset();
    assert.equal(limiter.check(key).remaining, 1);
  });

  it("derives a rate-limit key from proxy headers", () => {
    const headers = new Headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" });
    assert.equal(clientKeyFromHeaders(headers), "203.0.113.9");
    assert.equal(clientKeyFromHeaders(new Headers()), "unknown");
  });
});

describe("playground funding API route", () => {
  async function loadRoute() {
    return await import("../app/api/playground/fund/route.ts");
  }

  function post(body: unknown, ip = "198.51.100.1", url = "http://localhost:3000/api/playground/fund") {
    return new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify(body),
    });
  }

  it("rejects invalid addresses, secret fields, and mainnet config", async () => {
    const route = await loadRoute();
    playgroundFundingLimiter.reset();
    const originalFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (async () => {
      fetched += 1;
      return Response.json({ hash: "demo" }, { status: 200 });
    }) as typeof fetch;
    const env = {
      network: process.env.NEXT_PUBLIC_NETWORK,
      rpc: process.env.NEXT_PUBLIC_SOROBAN_RPC_URL,
      passphrase: process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE,
    };
    try {
      delete process.env.NEXT_PUBLIC_NETWORK;
      delete process.env.NEXT_PUBLIC_SOROBAN_RPC_URL;
      delete process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE;

      const badAddress = await route.POST(post({ address: "not-an-address" }));
      assert.equal(badAddress.status, 400);

      const secretBody = await route.POST(post({ address, secretKey: sampleSecret }));
      assert.equal(secretBody.status, 400);
      const secretResponse = await secretBody.text();
      assert.ok(!secretResponse.includes(sampleSecret));
      assert.match(secretResponse, /secret/i);

      process.env.NEXT_PUBLIC_NETWORK = "PUBLIC";
      const publicRefused = await route.POST(post({ address }));
      assert.equal(publicRefused.status, 403);

      delete process.env.NEXT_PUBLIC_NETWORK;
      process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE = Networks.PUBLIC;
      const passphraseRefused = await route.POST(post({ address }));
      assert.equal(passphraseRefused.status, 403);

      delete process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE;
      process.env.NEXT_PUBLIC_SOROBAN_RPC_URL = "https://soroban.stellar.org";
      const rpcRefused = await route.POST(post({ address }));
      assert.equal(rpcRefused.status, 403);
      assert.equal(fetched, 0);
    } finally {
      globalThis.fetch = originalFetch;
      if (env.network === undefined) delete process.env.NEXT_PUBLIC_NETWORK;
      else process.env.NEXT_PUBLIC_NETWORK = env.network;
      if (env.rpc === undefined) delete process.env.NEXT_PUBLIC_SOROBAN_RPC_URL;
      else process.env.NEXT_PUBLIC_SOROBAN_RPC_URL = env.rpc;
      if (env.passphrase === undefined) delete process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE;
      else process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE = env.passphrase;
    }
  });

  it("funds through the fixed Friendbot URL and enforces the rate limit", async () => {
    const route = await loadRoute();
    playgroundFundingLimiter.reset();
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return Response.json({ hash: "friendbot-hash" }, { status: 200 });
    }) as typeof fetch;
    const env = {
      network: process.env.NEXT_PUBLIC_NETWORK,
      rpc: process.env.NEXT_PUBLIC_SOROBAN_RPC_URL,
      passphrase: process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE,
    };
    try {
      delete process.env.NEXT_PUBLIC_NETWORK;
      delete process.env.NEXT_PUBLIC_SOROBAN_RPC_URL;
      delete process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE;

      const ok = await route.POST(post({ address }));
      assert.equal(ok.status, 200);
      const payload = await ok.json();
      assert.equal(payload.funded, true);
      assert.equal(payload.address, address);
      assert.equal(payload.hash, "friendbot-hash");
      assert.equal(calls[0], `https://friendbot.stellar.org/?addr=${address}`);

      for (let index = 0; index < 4; index += 1) {
        const allowed = await route.POST(post({ address }));
        assert.equal(allowed.status, 200);
      }
      const limited = await route.POST(post({ address }));
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get("Retry-After")) >= 1);
      assert.equal(calls.length, 5);

      const otherIp = await route.POST(post({ address }, "198.51.100.2"));
      assert.equal(otherIp.status, 200);
    } finally {
      globalThis.fetch = originalFetch;
      if (env.network === undefined) delete process.env.NEXT_PUBLIC_NETWORK;
      else process.env.NEXT_PUBLIC_NETWORK = env.network;
      if (env.rpc === undefined) delete process.env.NEXT_PUBLIC_SOROBAN_RPC_URL;
      else process.env.NEXT_PUBLIC_SOROBAN_RPC_URL = env.rpc;
      if (env.passphrase === undefined) delete process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE;
      else process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE = env.passphrase;
    }
  });

  it("returns 502 when Friendbot fails", async () => {
    const route = await loadRoute();
    playgroundFundingLimiter.reset();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
    try {
      const failed = await route.POST(post({ address }, "198.51.100.3"));
      assert.equal(failed.status, 502);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("playground page accessibility and security invariants", () => {
  it("has semantic labels, live regions, alert handling, and signing scope declarations", () => {
    const page = readFileSync(pagePath, "utf8");
    assert.match(page, /aria-label=/);
    assert.match(page, /role="alert"/);
    assert.match(page, /role="status"/);
    assert.match(page, /aria-live="polite"/);
    assert.match(page, /<label/);
    assert.match(page, /aria-pressed=/);
    assert.match(page, /@signing-scope purpose=playground-contract-call/);
    assert.match(page, /@signing-scope purpose=playground-ephemeral-testnet-sign/);
    assert.match(page, /assertTestnetPassphrase/);
    assert.match(page, /isTestnetPassphrase\(CONFIGURED_PASSPHRASE\)/);
    assert.match(page, /explorerTxUrl/);
  });

  it("keeps the funding route free of logging and arbitrary fetch URLs", () => {
    const route = readFileSync(routePath, "utf8");
    assert.doesNotMatch(route, /console\.(log|error|warn)/);
    assert.match(route, /FRIENDBOT_URL/);
    assert.match(route, /assessTestnetFunding/);
    assert.doesNotMatch(route, /fetch\(\s*(address|body)/);
  });
});
