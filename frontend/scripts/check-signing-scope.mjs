#!/usr/bin/env node
/**
 * Signing-scope gate (issue #896).
 *
 * Every place the frontend asks a key, a wallet or an authenticator to sign
 * must declare how narrow that signature is, so a small mistake cannot turn a
 * consent key or a wallet prompt into an unbounded authorisation. The scope is
 * a comment placed directly above the signing call:
 *
 *   // @signing-scope purpose=<id> domain=<tag|none> contract=<configured|none>
 *   //   amount=<bound|none> expiry=<bound|none> replay=<nonce|challenge|sequence|none>
 *
 * `none` is a legal, explicit answer where a dimension does not apply (a wallet
 * transaction has no domain tag), but it must be written down. Raw-key signing
 * (`Keypair.sign`) signs whatever bytes it is handed, so it may not declare
 * `none` for domain, contract, expiry or replay. Dynamically built intents that
 * static analysis cannot see must also pass the runtime assertion
 * `assertClaimIntentScope` before they are signed.
 *
 * Run: `node scripts/check-signing-scope.mjs` (wired into `npm run lint`);
 * `--self-test` proves the rules against seeded violations. See
 * docs/SESSION_KEYS_SECURITY.md ("Declaring signing scope").
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const SOURCE_ROOTS = ["app", "components", "lib"];
const EXTENSIONS = new Set([".ts", ".tsx"]);
const ALLOWLIST_FILE = path.join(
  ROOT,
  "scripts",
  "signing-scope-allowlist.json",
);
const TEST_FILE =
  /(?:\.(?:test|spec)\.[^.]+$|\.stories\.[^.]+$|[\\/]__(?:mocks|tests|fixtures)__[\\/]|[\\/]test[\\/]mocks[\\/])/;

export const REQUIRED_KEYS = [
  "purpose",
  "domain",
  "contract",
  "amount",
  "expiry",
  "replay",
];
/** Dimensions a raw-key signature must bound: the key signs any bytes it is given. */
const RAW_KEY_MUST_BOUND = ["domain", "contract", "expiry", "replay"];
const PLACEHOLDERS = new Set(["", "?", "todo", "tbd", "fixme", "unknown"]);
/** Values that claim a bound without providing one; never valid for a raw-key signature. */
const VACUOUS = new Set([
  "none",
  "n/a",
  "na",
  "-",
  "null",
  "undefined",
  "never",
  "forever",
  "unbounded",
  "unlimited",
  "infinite",
  "any",
]);
/** `await`, a member path and a call to `fn(`: the value must come from that function. */
const callOf = (fn) =>
  new RegExp(`^(?:await\\s+)?(?:[\\w$]+(?:\\?)?\\.)*${fn}\\s*\\(`);
const SCOPE_WINDOW = 8;

/** Primitive signing calls, by kind. */
const PRIMITIVES = [
  {
    kind: "wallet",
    label: "signTransaction(",
    pattern: /\bsignTransaction\s*\(/g,
  },
  { kind: "wallet", label: "signMessage(", pattern: /\bsignMessage\s*\(/g },
  { kind: "wallet", label: "signAuthEntry(", pattern: /\bsignAuthEntry\s*\(/g },
  // A signing callback injected as a dependency (`deps.sign(claim)`) is a wallet
  // call in disguise, not a raw key.
  { kind: "wallet", label: "deps.sign(", pattern: /\bdeps\s*\.\s*sign\s*\(/g },
  {
    kind: "raw-key",
    label: ".sign(",
    pattern: /(?<!\bthis)(?<!\bdeps)\.sign\s*\(/g,
  },
  {
    kind: "webauthn",
    label: "credentials.get/create(",
    pattern: /\bcredentials\s*\.\s*(?:get|create)\s*\(/g,
  },
];
const PRIMITIVE_NAMES = ["signTransaction", "signMessage", "signAuthEntry"];

/** Replace comments with whitespace, keeping line numbers and string contents. */
export function stripComments(source) {
  let result = "";
  let state = "code";
  let quote = "";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === "line-comment") {
      if (character === "\n" || character === "\r") {
        result += character;
        state = "code";
      } else result += " ";
      continue;
    }
    if (state === "block-comment") {
      if (character === "*" && next === "/") {
        result += "  ";
        index += 1;
        state = "code";
      } else
        result += character === "\n" || character === "\r" ? character : " ";
      continue;
    }
    result += character;
    if (state === "code" && character === "/" && next === "/") {
      result = result.slice(0, -1) + "  ";
      index += 1;
      state = "line-comment";
    } else if (state === "code" && character === "/" && next === "*") {
      result = result.slice(0, -1) + "  ";
      index += 1;
      state = "block-comment";
    } else if (character === quote && character !== "") {
      state = "code";
      quote = "";
    } else if (
      state === "code" &&
      (character === "'" || character === '"' || character === "`")
    ) {
      state = "string";
      quote = character;
    } else if (state === "string" && character === "\\") {
      result += next ?? "";
      index += 1;
    }
  }
  return result;
}

/**
 * Blank the contents of single- and double-quoted strings (keeping the quotes and
 * line numbers) so a string that merely mentions `.sign(` is not a call. Template
 * literals are left alone on purpose: `${...}` can hold a real call.
 */
export function blankQuotedStrings(code) {
  return code.replace(
    /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g,
    (m) => m[0] + " ".repeat(m.length - 2) + m[0],
  );
}

/** Parses `key=value` pairs (value may be "quoted") from a scope comment body. */
export function parseScope(text) {
  const scope = {};
  for (const match of text.matchAll(/([a-z-]+)=("[^"]*"|\S+)/g)) {
    scope[match[1]] = match[2].replace(/^"|"$/g, "").trim();
  }
  return scope;
}

/** Collects the scope comment that sits within SCOPE_WINDOW lines above `lineIndex`. */
function scopeAbove(lines, lineIndex) {
  for (let i = lineIndex; i >= Math.max(0, lineIndex - SCOPE_WINDOW); i -= 1) {
    const marker = lines[i].indexOf("@signing-scope");
    if (marker < 0) continue;
    let body = lines[i].slice(marker + "@signing-scope".length);
    // A scope may continue over following comment lines until the code starts.
    for (let j = i + 1; j <= lineIndex; j += 1) {
      const continuation = lines[j].trim();
      if (!/^(\/\/|\*|\/\*)/.test(continuation)) break;
      body += ` ${continuation.replace(/^(\/\/+|\/?\*+\/?)/, "")}`;
    }
    return { line: i + 1, body };
  }
  return null;
}

function isDeclaration(line, name) {
  const at = line.search(new RegExp(`\\b${name}\\s*\\(`));
  if (at < 0) return false;
  const before = line.slice(0, at);
  const trimmed = line.trim();
  if (/\b(?:async|function|get|set)\s+$/.test(before)) return true;
  // Interface / type member: `signTransaction(txXdr: string): Promise<string>;`
  if (
    new RegExp(
      `^(?:readonly\\s+)?${name}\\s*\\(.*\\)\\s*:\\s*[\\w<>\\[\\]| ]+;?$`,
    ).test(trimmed)
  )
    return true;
  return false;
}

/** Names a file introduces as aliases of a signing primitive. */
function findAliases(code) {
  const aliases = new Set();
  const names = PRIMITIVE_NAMES.join("|");
  for (const m of code.matchAll(
    new RegExp(`\\b(?:${names})\\s+as\\s+(\\w+)`, "g"),
  ))
    aliases.add(m[1]);
  for (const m of code.matchAll(
    new RegExp(
      `\\b(?:const|let|var)\\s+(\\w+)\\s*=\\s*[\\w.]*\\b(?:${names})\\b(?!\\s*\\()`,
      "g",
    ),
  ))
    aliases.add(m[1]);
  for (const m of code.matchAll(
    new RegExp(`\\b(?:${names})\\s*:\\s*(\\w+)\\s*[,}]`, "g"),
  ))
    aliases.add(m[1]);
  return aliases;
}

function fileHasAlbedo(code) {
  return /albedo/i.test(code);
}

/**
 * All signing sites in `source`. Each is `{ line, kind, label }` (1-based line).
 * Detects direct calls, aliases (`import { signTransaction as s }`,
 * `const s = signTransaction`, `{ signTransaction: s }`) and re-exports.
 */
export function findSigningSites(source) {
  const code = blankQuotedStrings(stripComments(source));
  const lines = code.split("\n");
  const sites = [];
  const seen = new Set();
  const add = (line, kind, label) => {
    const key = `${line}:${label}`;
    if (seen.has(key)) return;
    seen.add(key);
    sites.push({ line, kind, label });
  };

  lines.forEach((text, index) => {
    for (const primitive of PRIMITIVES) {
      primitive.pattern.lastIndex = 0;
      if (!primitive.pattern.test(text)) continue;
      const name = PRIMITIVE_NAMES.find((n) => primitive.label.startsWith(n));
      if (name && isDeclaration(text, name)) continue;
      add(index + 1, primitive.kind, primitive.label);
    }
    if (fileHasAlbedo(code) && /\.\s*tx\s*\(/.test(text))
      add(index + 1, "wallet", "albedo.tx(");
    // Re-exports of a primitive hand the capability to every importer.
    if (
      /\bexport\b[^;]*\b(?:signTransaction|signMessage|signAuthEntry)\b/.test(
        text,
      ) &&
      /\bfrom\b|\bexport\s*\{/.test(text)
    ) {
      add(index + 1, "re-export", "re-export of a signing primitive");
    }
  });

  for (const alias of findAliases(code)) {
    const call = new RegExp(`(?<![\\w.])${alias}\\s*\\(`);
    lines.forEach((text, index) => {
      if (call.test(text) && !isDeclaration(text, alias))
        add(index + 1, "wallet", `${alias}( (alias of a signing primitive)`);
    });
  }
  return sites;
}

/** Static + declaration checks for one file. Returns `file:line: message` strings. */
export function findSigningViolations(
  source,
  file = "source.ts",
  allowlist = [],
) {
  const relative = path.isAbsolute(file)
    ? path.relative(ROOT, file).split(path.sep).join("/")
    : file;
  const lines = source.split("\n");
  const violations = [];
  const isTest = TEST_FILE.test(file);
  const report = (line, message) =>
    violations.push(`${relative}:${line}: ${message}`);

  const fileLevel = lines.findIndex(
    (l) => l.includes("@signing-scope") && /\btest-only\b/.test(l),
  );
  if (fileLevel >= 0) {
    const scope = parseScope(lines[fileLevel]);
    if (!isTest)
      report(
        fileLevel + 1,
        "`@signing-scope test-only` is only allowed in test, spec, story and mock files",
      );
    else if (!scope.reason)
      report(
        fileLevel + 1,
        '`@signing-scope test-only` must say why with reason="..."',
      );
  }
  const testOnly =
    isTest && fileLevel >= 0 && Boolean(parseScope(lines[fileLevel]).reason);

  for (const site of findSigningSites(source)) {
    if (testOnly) continue;
    const lineText = lines[site.line - 1] ?? "";
    if (
      allowlist.some(
        (entry) => entry.file === relative && lineText.includes(entry.match),
      )
    )
      continue;

    const found = scopeAbove(lines, site.line - 1);
    if (!found) {
      report(
        site.line,
        `signing call \`${site.label}\` has no @signing-scope declaration (missing scope element${
          REQUIRED_KEYS.length > 1 ? "s" : ""
        }: ${REQUIRED_KEYS.join(", ")})`,
      );
      continue;
    }
    const scope = parseScope(found.body);
    if (/\btest-only\b/.test(found.body)) {
      if (!isTest)
        report(
          found.line,
          "`test-only` scope is only allowed in test, spec, story and mock files",
        );
      continue;
    }
    for (const key of REQUIRED_KEYS) {
      if (PLACEHOLDERS.has((scope[key] ?? "").toLowerCase())) {
        report(
          site.line,
          `signing call \`${site.label}\` is missing scope element \`${key}\` (declared at line ${found.line})`,
        );
      }
    }
    if (site.kind === "raw-key") {
      for (const key of RAW_KEY_MUST_BOUND) {
        if (VACUOUS.has((scope[key] ?? "").toLowerCase())) {
          report(
            site.line,
            `raw-key signing \`${site.label}\` signs any bytes it is given, so \`${key}=${scope[key]}\` is not allowed: declare a ${
              {
                domain: "domain tag",
                contract: "contract id",
                expiry: "deadline",
                replay: "single-use nonce",
              }[key]
            }`,
          );
        }
      }
      const domain = scope.domain;
      if (
        domain &&
        domain.toLowerCase() !== "none" &&
        !PLACEHOLDERS.has(domain.toLowerCase()) &&
        !stripComments(source).includes(domain)
      ) {
        report(
          site.line,
          `declared domain \`${domain}\` does not appear in this file, so the tag is not actually bound into what is signed`,
        );
      }
    }
  }

  if (!testOnly)
    violations.push(...findClaimIntentViolations(source, relative));
  return violations;
}

/**
 * Sponsor consent-key rules. A `ClaimIntent` literal must carry a deadline, take
 * its nonce from `nextNonce(` (a fresh claim must not reuse or peek one) and use
 * the configured contract id rather than a string literal. A file that signs an
 * intent must also pass it through the runtime assertion, which covers intents
 * assembled in ways static analysis cannot read (spreads, helper returns).
 */
export function findClaimIntentViolations(source, relative) {
  const violations = [];
  const code = stripComments(source);
  const report = (index, message) => {
    const line = code.slice(0, index).split("\n").length;
    violations.push(`${relative}:${line}: ${message}`);
  };

  const literal =
    /(?::\s*ClaimIntent\s*=|\bas\s+ClaimIntent\b|\bsatisfies\s+ClaimIntent\b)\s*\{/g;
  for (const match of code.matchAll(literal)) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let close = open;
    for (; close < code.length; close += 1) {
      if (code[close] === "{") depth += 1;
      else if (code[close] === "}" && (depth -= 1) === 0) break;
    }
    const body = code.slice(open, close + 1);
    if (/\.\.\./.test(body)) continue; // spreads: left to the runtime assertion
    const field = (name) =>
      new RegExp(`\\b${name}\\s*:\\s*([^,\\n}]+(?:\\([^)]*\\))?)`)
        .exec(body)?.[1]
        ?.trim();

    const deadline = field("deadline");
    if (!deadline || !callOf("intentDeadline").test(deadline)) {
      report(
        match.index,
        "ClaimIntent `deadline` must come straight from intentDeadline(), so it is bounded and never a literal or arbitrary expression",
      );
    }
    const nonce = field("nonce");
    if (!nonce || !callOf("nextNonce").test(nonce)) {
      report(
        match.index,
        `ClaimIntent nonce must come from nextNonce(...) so a fresh claim never reuses or peeks one (found ${nonce ?? "none"})`,
      );
    }
    const contractId = field("contractId");
    if (!contractId || /^["'`]/.test(contractId)) {
      report(
        match.index,
        "ClaimIntent contractId must be the configured contract constant, not a literal",
      );
    }
  }

  if (
    /\bsignClaim\s*\(/.test(code) &&
    !/\bassertClaimIntentScope\s*\(/.test(code) &&
    !/export\s+(?:async\s+)?function\s+signClaim\b/.test(code)
  ) {
    violations.push(
      `${relative}:1: file signs a ClaimIntent with signClaim() but never calls assertClaimIntentScope(); dynamic intents need the runtime assertion`,
    );
  }
  return violations;
}

function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory())
      return entry.name === "node_modules" ? [] : filesUnder(full);
    return EXTENSIONS.has(path.extname(entry.name)) ? [full] : [];
  });
}

export function loadAllowlist(file = ALLOWLIST_FILE) {
  const entries = JSON.parse(readFileSync(file, "utf8")).entries ?? [];
  const problems = entries.flatMap((entry, i) =>
    ["file", "match", "reason"]
      .filter((k) => !String(entry[k] ?? "").trim())
      .map((k) => `allowlist entry ${i + 1}: missing \`${k}\``),
  );
  return { entries, problems };
}

/** Scans the source roots; also reports allowlist entries that no longer match anything. */
export function scanSigningScope(
  roots = SOURCE_ROOTS.map((d) => path.join(ROOT, d)),
  allowlist = loadAllowlist(),
) {
  const violations = [...allowlist.problems];
  const used = new Set();
  for (const file of roots.flatMap(filesUnder)) {
    const source = readFileSync(file, "utf8");
    const relative = path.relative(ROOT, file).split(path.sep).join("/");
    for (const [i, entry] of allowlist.entries.entries()) {
      if (entry.file === relative && source.includes(entry.match)) used.add(i);
    }
    violations.push(...findSigningViolations(source, file, allowlist.entries));
  }
  allowlist.entries.forEach((entry, i) => {
    if (!used.has(i))
      violations.push(
        `scripts/signing-scope-allowlist.json: stale entry for ${entry.file} (\`${entry.match}\` no longer appears); remove it`,
      );
  });
  return violations;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (process.argv.includes("--self-test")) {
    // Not awaited at top level: the fixtures import this module back.
    import("./signing-scope-fixtures.mjs").then(({ runSelfTest }) =>
      runSelfTest(),
    );
  } else {
    const violations = scanSigningScope();
    if (violations.length) {
      console.error(
        `Signing-scope gate failed:\n${violations.join("\n")}\n\nDeclare scope as described in docs/SESSION_KEYS_SECURITY.md ("Declaring signing scope").`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        "Signing-scope gate passed: every signing call site declares a narrow scope.",
      );
    }
  }
}
