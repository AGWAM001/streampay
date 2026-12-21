/**
 * Offline verification for signed accrual statement bundles (issue #829).
 *
 * Usage:
 *   node dist/analytics/statement-cli.js bundle.json --pubkey G...
 *   node dist/analytics/statement-cli.js --dir /path/to/export --pubkey G...
 *
 * A directory export is `manifest.json` plus the files the manifest names
 * (`statement.json`, `detail.csv`). No network, no indexer: the bundle and
 * the operator public key pinned out of band are the whole input. `--pubkey`
 * is required; the only escape is an explicit `--allow-unpinned`, which
 * checks internal consistency only, prints a loud warning, never reports OK,
 * and exits 3. Exit status is 0 only when the manifest signature, every file
 * hash and every statement reconciliation verify against the pinned key.
 * Malformed input fails with a named error, never a stack trace.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  verifyStatementBundle,
  type StatementBundle,
  type StatementManifest,
} from "./statement.js";

function fail(message: string): never {
  console.error(`statement-verify: ${message}`);
  process.exit(2);
}

const args = process.argv.slice(2);
let bundlePath: string | undefined;
let dirPath: string | undefined;
let pinnedPublicKey: string | undefined;
let allowUnpinned = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--dir") dirPath = args[++i] ?? fail("--dir needs a path");
  else if (arg === "--pubkey") pinnedPublicKey = args[++i] ?? fail("--pubkey needs a Stellar public key");
  else if (arg === "--allow-unpinned") allowUnpinned = true;
  else if (arg.startsWith("--")) fail(`unknown flag ${arg}`);
  else if (bundlePath === undefined) bundlePath = arg;
  else fail(`unexpected argument ${arg}`);
}
if (!bundlePath && !dirPath) {
  fail("usage: statement-cli.js bundle.json --pubkey G... | --dir export-dir --pubkey G...");
}
if (!pinnedPublicKey && !allowUnpinned) {
  fail(
    "--pubkey is required: without the operator key pinned out of band, a forged bundle " +
      "verifies against the key named in its own manifest. Pass --pubkey G... or, to check " +
      "internal consistency only, --allow-unpinned.",
  );
}

function readText(path: string, what: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    fail(`cannot read ${what} file ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function readJson(path: string, what: string): unknown {
  const text = readText(path, what);
  try {
    return JSON.parse(text);
  } catch {
    fail(`${what} file ${path} is not valid JSON; the bundle is malformed or truncated`);
  }
}

let bundle: StatementBundle;
if (dirPath) {
  const rawManifest = readJson(join(dirPath, "manifest.json"), "manifest");
  if (rawManifest === null || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
    fail(`manifest file ${join(dirPath, "manifest.json")} is not a statement manifest`);
  }
  const manifest = rawManifest as StatementManifest;
  const files: Record<string, string> = {};
  if (Array.isArray(manifest.files)) {
    for (const entry of manifest.files) {
      if (entry && typeof entry.path === "string") {
        files[entry.path] = readText(join(dirPath, entry.path), entry.path);
      }
    }
  }
  bundle = { manifest, files };
} else {
  const parsed = readJson(bundlePath!, "bundle");
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    !("manifest" in parsed) ||
    !("files" in parsed) ||
    typeof (parsed as { files?: unknown }).files !== "object" ||
    (parsed as { files?: unknown }).files === null
  ) {
    fail(`bundle file ${bundlePath} is not a signed statement bundle (expected manifest and files)`);
  }
  bundle = parsed as StatementBundle;
}

const result = verifyStatementBundle(bundle, { pinnedPublicKey });
const { manifest } = bundle;
if (manifest && typeof manifest === "object" && manifest.subject && manifest.period) {
  console.log(
    `statement ${manifest.subject.address}: period ${manifest.period.from_ms}..${manifest.period.to_ms}, ` +
      `as of ledger ${manifest.as_of?.ledger} seq ${manifest.as_of?.seq}: ` +
      `${result.streamCount} stream(s), ${result.tokenCount} token(s), signer ${manifest.signer_public_key}` +
      (pinnedPublicKey ? " (pinned)" : " (NOT pinned)"),
  );
}
for (const warning of result.warnings) console.log(`warning: ${warning}`);
if (!result.ok) {
  for (const error of result.errors) console.error(`FAIL: ${error}`);
  process.exit(1);
}
if (!pinnedPublicKey) {
  console.error(
    "WARNING: --allow-unpinned: the signer was NOT checked against an operator key pinned out of band. " +
      "Anyone can produce a bundle that passes this check.",
  );
  console.log("UNPINNED: manifest signature and file hashes are internally consistent; signer identity NOT verified");
  process.exit(3);
}
console.log("OK: manifest signature, file hashes and statement reconciliation verify against the pinned operator key");
