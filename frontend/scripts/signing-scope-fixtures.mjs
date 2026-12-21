/**
 * Fixtures for the signing-scope gate: one passing declaration per kind of site
 * and a seeded violation for every rule. `expect: []` means "no violations";
 * otherwise every string must appear in the reported messages, which name the
 * file and the missing scope element.
 */
import { findSigningViolations } from "./check-signing-scope.mjs";

const FULL =
  "purpose=demo domain=none contract=caller-built-xdr amount=wallet-prompt expiry=tx-timebounds replay=account-sequence";
const RAW =
  "purpose=demo domain=DEMO_DOMAIN contract=intent.contractId amount=intent.amount expiry=intent.deadline replay=intent.nonce";

export const CASES = [
  // ── nonce / expiry validation gaps ─────────────────────────────────────────
  {
    name: "a raw-key scope declaring expiry=never is not a bound",
    file: "lib/vacuous-expiry.ts",
    source: `const DEMO_DOMAIN = "Demo/v1";\n// @signing-scope purpose=demo domain=DEMO_DOMAIN contract=intent.contractId amount=none expiry=never replay=intent.nonce\nconst sig = keypair.sign(digest);\n`,
    expect: ["lib/vacuous-expiry.ts", "expiry=never"],
  },
  {
    name: "a raw-key scope declaring replay=n/a is not a bound",
    file: "lib/vacuous-replay.ts",
    source: `const DEMO_DOMAIN = "Demo/v1";\n// @signing-scope purpose=demo domain=DEMO_DOMAIN contract=intent.contractId amount=none expiry=intent.deadline replay=n/a\nconst sig = keypair.sign(digest);\n`,
    expect: ["lib/vacuous-replay.ts", "replay=n/a"],
  },
  {
    name: "a ClaimIntent deadline that is an arbitrary expression fails",
    file: "lib/far-deadline.ts",
    source: `const intent: ClaimIntent = { contractId: CONTRACT_ID, deadline: Date.now() + 315360000, nonce: nextNonce("a") };\n`,
    expect: ["far-deadline.ts", "intentDeadline()"],
  },
  {
    name: "a ClaimIntent nonce that only mentions nextNonce in a fallback fails",
    file: "lib/fallback-nonce.ts",
    source: `const intent: ClaimIntent = { contractId: CONTRACT_ID, deadline: intentDeadline(), nonce: cached ?? nextNonce("a") };\n`,
    expect: ["fallback-nonce.ts", "nextNonce"],
  },
  {
    name: "a ClaimIntent with deadline from intentDeadline() and nonce from nextNonce() passes",
    file: "lib/ok-intent.ts",
    source: `const intent: ClaimIntent = { contractId: CONTRACT_ID, deadline: intentDeadline(), nonce: nextNonce("a") };\n`,
    expect: [],
  },
  // ── accepted ────────────────────────────────────────────────────────────────
  {
    name: "a wallet call with a complete scope passes",
    file: "lib/ok-wallet.ts",
    source: `// @signing-scope ${FULL}\nconst r = await signTransaction(xdr, { networkPassphrase });\n`,
    expect: [],
  },
  {
    name: "a multi-line scope comment passes",
    file: "lib/ok-multiline.ts",
    source:
      "// @signing-scope purpose=demo domain=none contract=caller-built-xdr\n//   amount=wallet-prompt expiry=tx-timebounds replay=account-sequence\nconst r = await signTransaction(xdr);\n",
    expect: [],
  },
  {
    name: "a raw-key call that binds domain, contract, expiry and nonce passes",
    file: "lib/ok-raw.ts",
    source: `const DEMO_DOMAIN = "Demo/v1";\n// @signing-scope ${RAW}\nconst sig = keypair.sign(digest);\n`,
    expect: [],
  },
  {
    name: "interface and method declarations are not call sites",
    file: "lib/declarations.ts",
    source:
      "interface Wallet {\n  signTransaction(txXdr: string, network: string): Promise<string>;\n}\nclass A {\n  async signTransaction(txXdr: string): Promise<string> { return txXdr; }\n}\n",
    expect: [],
  },
  {
    name: "a test-only file is accepted with a reason",
    file: "lib/thing.test.ts",
    source:
      '// @signing-scope test-only reason="throwaway fixture keys"\nconst sig = Keypair.random().sign(Buffer.from("x"));\n',
    expect: [],
  },
  {
    name: "signing words inside comments and strings are ignored",
    file: "lib/comments.ts",
    source:
      '// we call signTransaction( later\nconst note = "keypair.sign(" ;\n',
    expect: [],
  },

  // ── seeded violations ───────────────────────────────────────────────────────
  {
    name: "a signing call with no declaration fails and names the file and elements",
    file: "lib/no-scope.ts",
    source: "const r = await signTransaction(xdr);\n",
    expect: [
      "lib/no-scope.ts:1",
      "no @signing-scope declaration",
      "domain",
      "expiry",
      "replay",
    ],
  },
  {
    name: "a missing domain tag fails",
    file: "lib/no-domain.ts",
    source: `// @signing-scope purpose=demo contract=c amount=none expiry=deadline replay=nonce\nconst r = await signTransaction(xdr);\n`,
    expect: ["lib/no-domain.ts:2", "missing scope element `domain`"],
  },
  {
    name: "an unbounded deadline on a consent key fails",
    file: "lib/no-deadline.ts",
    source: `const DEMO_DOMAIN = "Demo/v1";\n// @signing-scope purpose=demo domain=DEMO_DOMAIN contract=c amount=a expiry=none replay=n\nconst sig = keypair.sign(digest);\n`,
    expect: [
      "lib/no-deadline.ts:3",
      "`expiry=none` is not allowed",
      "deadline",
    ],
  },
  {
    name: "signing arbitrary XDR through a consent key fails",
    file: "lib/arbitrary-xdr.ts",
    source: `// @signing-scope purpose=demo domain=none contract=none amount=none expiry=none replay=none\nconst sig = consentKey.sign(Buffer.from(userSuppliedXdr, "base64"));\n`,
    expect: [
      "lib/arbitrary-xdr.ts:2",
      "`domain=none` is not allowed",
      "domain tag",
    ],
  },
  {
    name: "a declared domain that is not in the file fails",
    file: "lib/phantom-domain.ts",
    source: `// @signing-scope ${RAW}\nconst sig = keypair.sign(digest);\n`,
    expect: ["declared domain `DEMO_DOMAIN` does not appear in this file"],
  },
  {
    name: "a placeholder value is treated as missing",
    file: "lib/placeholder.ts",
    source:
      "// @signing-scope purpose=demo domain=TODO contract=c amount=a expiry=e replay=r\nconst r = await signMessage(msg);\n",
    expect: ["missing scope element `domain`"],
  },
  {
    name: "test-only is rejected outside test files",
    file: "lib/prod.ts",
    source:
      '// @signing-scope test-only reason="nope"\nconst sig = keypair.sign(d);\n',
    expect: ["only allowed in test, spec, story and mock files"],
  },
  {
    name: "test-only needs a reason",
    file: "lib/thing.spec.ts",
    source: "// @signing-scope test-only\nconst sig = keypair.sign(d);\n",
    expect: ["must say why"],
  },

  // ── indirection ─────────────────────────────────────────────────────────────
  {
    name: "an import alias cannot hide a signing primitive",
    file: "lib/alias.ts",
    source:
      'import { signTransaction as quietly } from "@stellar/freighter-api";\nconst r = await quietly(xdr);\n',
    expect: ["lib/alias.ts:2", "alias of a signing primitive"],
  },
  {
    name: "a const alias cannot hide a signing primitive",
    file: "lib/const-alias.ts",
    source: "const sign = signTransaction;\nawait sign(xdr);\n",
    expect: ["lib/const-alias.ts:2", "alias of a signing primitive"],
  },
  {
    name: "a destructured rename cannot hide a signing primitive",
    file: "lib/destructure.ts",
    source: "const { signTransaction: go } = useWallet();\nawait go(xdr);\n",
    expect: ["lib/destructure.ts:2", "alias of a signing primitive"],
  },
  {
    name: "a re-export of a signing primitive is itself a site",
    file: "lib/reexport.ts",
    source: 'export { signTransaction } from "@stellar/freighter-api";\n',
    expect: ["lib/reexport.ts:1", "re-export of a signing primitive"],
  },
  {
    name: "an injected signing callback is a signing call",
    file: "lib/deps.ts",
    source: "const out = await this.deps.sign(claim);\n",
    expect: ["lib/deps.ts:1", "deps.sign("],
  },

  // ── sponsor consent-key intents ─────────────────────────────────────────────
  {
    name: "a well-formed intent passes",
    file: "app/ok-intent.tsx",
    source: `const intent: ClaimIntent = {\n  contractId: STREAMING_CONTRACT_ID,\n  nonce: nextNonce(scope).toString(),\n  deadline: intentDeadline(),\n};\nassertClaimIntentScope(intent, { contractId: STREAMING_CONTRACT_ID });\nawait signClaim(key, intent);\n`,
    expect: [],
  },
  {
    name: "an intent built without a deadline fails",
    file: "app/no-deadline.tsx",
    source: `const intent: ClaimIntent = {\n  contractId: STREAMING_CONTRACT_ID,\n  nonce: nextNonce(scope).toString(),\n};\nassertClaimIntentScope(intent, { contractId: STREAMING_CONTRACT_ID });\n`,
    expect: ["app/no-deadline.tsx:1", "intentDeadline()"],
  },
  {
    name: "a peeked or reused nonce on a fresh claim fails",
    file: "app/peeked.tsx",
    source: `const intent: ClaimIntent = {\n  contractId: STREAMING_CONTRACT_ID,\n  nonce: peekNonce(scope).toString(),\n  deadline: intentDeadline(),\n};\nassertClaimIntentScope(intent, { contractId: STREAMING_CONTRACT_ID });\n`,
    expect: [
      "app/peeked.tsx:1",
      "nonce must come from nextNonce(",
      "peekNonce",
    ],
  },
  {
    name: "an intent for a hard-coded contract fails",
    file: "app/other-contract.tsx",
    source: `const intent: ClaimIntent = {\n  contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMDR4",\n  nonce: nextNonce(scope).toString(),\n  deadline: intentDeadline(),\n};\nassertClaimIntentScope(intent, { contractId: STREAMING_CONTRACT_ID });\n`,
    expect: [
      "app/other-contract.tsx:1",
      "configured contract constant, not a literal",
    ],
  },
  {
    name: "a signed intent with no runtime assertion fails, even if built dynamically",
    file: "app/dynamic.tsx",
    source:
      "const intent = await buildIntentSomewhere();\nawait signClaim(key, intent);\n",
    expect: [
      "app/dynamic.tsx",
      "never calls assertClaimIntentScope()",
      "runtime assertion",
    ],
  },
];

export function runCase(testCase) {
  return findSigningViolations(testCase.source, testCase.file);
}

export function runSelfTest() {
  const failures = [];
  for (const testCase of CASES) {
    const found = runCase(testCase).join("\n");
    if (testCase.expect.length === 0) {
      if (found)
        failures.push(
          `${testCase.name}: expected no violations, got\n${found}`,
        );
    } else {
      const absent = testCase.expect.filter(
        (needle) => !found.includes(needle),
      );
      if (!found)
        failures.push(`${testCase.name}: expected a violation, got none`);
      else if (absent.length)
        failures.push(
          `${testCase.name}: message lacks ${JSON.stringify(absent)}; got\n${found}`,
        );
    }
  }
  if (failures.length)
    throw new Error(
      `signing-scope gate self-test failed:\n${failures.join("\n")}`,
    );
  console.log(
    `Signing-scope gate self-test passed: ${CASES.length} fixtures (accepted declarations, seeded violations and indirection cases).`,
  );
}
