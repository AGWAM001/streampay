import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Address, SorobanDataBuilder } from "@stellar/stellar-sdk";
import {
  MIGRATE_CHECK_SCHEMA,
  MIGRATE_CODEMOD_SCHEMA,
  MIGRATE_PAIR_SCHEMA,
  ROUTING_SCHEMA,
  loadRoutingTable,
  runMigrateCheck,
  runMigrateCodemod,
  runMigratePair,
} from "../src/migrate.ts";

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const fixtures = fileURLToPath(new URL("./fixtures/migrate", import.meta.url));
const coreId = "CBEPDNVYXQGWB5YUBXKJWYJA7OXTZW5LFLNO5JRRGE6Z6C5OSUZPCCEL";
const adminId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const governor = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const secret = "SBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function runCliAsync(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function tempFixture(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "streampay-migrate-"));
  cpSync(join(fixtures, name), dir, { recursive: true });
  return dir;
}

test("routing table is generated from the spec and stays in sync across SDKs", () => {
  const table = loadRoutingTable();
  assert.equal(table.schema, ROUTING_SCHEMA);
  // 191 spec functions collapse to 187 method names (4 shared core/admin methods).
  assert.equal(Object.keys(table.methods).length, 187);
  assert.equal(
    table.core_only_methods.length + table.admin_only_methods.length + table.shared_methods.length,
    187
  );
  assert.ok(table.admin_only_methods.includes("withdraw_many"));
  assert.ok(table.admin_only_methods.includes("core_contract"));
  assert.ok(table.admin_only_methods.includes("governor"));
  assert.ok(table.core_only_methods.includes("withdraw"));
  assert.deepEqual(table.shared_methods, [
    "get_condition",
    "get_dispute",
    "is_release_gated",
    "sender_history",
  ]);
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  assert.ok(readFileSync(join(repoRoot, "sdks/typescript/src/routing.ts"), "utf8").includes(table.spec_fingerprint));
  assert.ok(readFileSync(join(repoRoot, "sdks/python/streampay/_routing.py"), "utf8").includes(table.spec_fingerprint));
  assert.ok(readFileSync(join(repoRoot, "sdks/rust/src/routing.rs"), "utf8").includes(table.spec_fingerprint));
});

test("migrate check reports legacy single-contract code without leaking secrets", () => {
  const report = runMigrateCheck({ path: join(fixtures, "legacy"), json: true });
  assert.equal(report.schema, MIGRATE_CHECK_SCHEMA);
  assert.equal(report.ok, false);
  const codes = new Set(report.findings.map((finding) => finding.code));
  assert.ok(codes.has("legacy_single_contract_config"));
  assert.ok(codes.has("missing_admin_contract_option"));
  assert.ok(codes.has("admin_method_requires_admin_contract"));
  assert.ok(codes.has("admin_method_on_core_client"));
  const json = JSON.stringify(report);
  assert.ok(!json.includes(secret));
  assert.ok(!json.includes("SBAAAA"));
  assert.ok(report.files.some((file) => file.path === "app.ts" && file.status === "needs_migration"));
  assert.ok(report.files.some((file) => file.path === "app.ts" && file.findings > 0));

  const cli = runCli(["migrate", "check", "--path", join(fixtures, "legacy"), "--json"]);
  assert.equal(cli.status, 1);
  const parsed = JSON.parse(cli.stdout) as { ok: boolean; findings: unknown[] };
  assert.equal(parsed.ok, false);
  assert.ok(parsed.findings.length > 0);
  assert.ok(!cli.stdout.includes(secret));

  const human = runCli(["migrate", "check", "--path", join(fixtures, "legacy")]);
  assert.equal(human.status, 1);
  assert.match(human.stdout, /Result: FAIL/);
  assert.match(human.stdout, /missing_admin_contract_option/);
  assert.ok(!human.stdout.includes(secret));
});

test("migrate check passes on the migrated fixture and reports per-file status", () => {
  const report = runMigrateCheck({ path: join(fixtures, "migrated"), json: true });
  assert.equal(report.ok, true);
  assert.equal(report.findings.length, 0);
  assert.equal(report.summary.files_with_findings, 0);
  assert.ok(report.files.every((file) => file.status === "ok"));
  const cli = runCli(["migrate", "check", "--path", join(fixtures, "migrated")]);
  assert.equal(cli.status, 0);
  assert.match(cli.stdout, /Result: PASS/);
});

test("codemod dry-run shows a diff, --write fixes TS/Python/Rust, and reruns are idempotent", () => {
  const dir = tempFixture("legacy");
  try {
    const before = readFileSync(join(dir, "app.ts"), "utf8");
    const dry = runMigrateCodemod({ path: dir, json: true });
    assert.equal(dry.schema, MIGRATE_CODEMOD_SCHEMA);
    assert.equal(dry.dry_run, true);
    assert.equal(dry.written, false);
    assert.equal(readFileSync(join(dir, "app.ts"), "utf8"), before);
    assert.match(dry.diff, /\+  adminContractId: process\.env\.ADMIN_CONTRACT_ID,/);
    assert.match(dry.diff, /\+    admin_contract_id=os\.environ\.get\("ADMIN_CONTRACT_ID"\),/);
    assert.match(dry.diff, /\+    let client = AdminReadClient::new\(Rpc\);/);
    assert.match(dry.diff, /\+ADMIN_CONTRACT_ID=<admin-contract-id>/);
    assert.ok(dry.files.filter((file) => file.changed).length >= 4);

    const cliDry = runCli(["migrate", "codemod", "--path", dir]);
    assert.equal(cliDry.status, 0);
    assert.match(cliDry.stdout, /dry-run/);
    assert.equal(readFileSync(join(dir, "app.ts"), "utf8"), before);

    const written = runMigrateCodemod({ path: dir, write: true, json: true });
    assert.equal(written.written, true);
    assert.equal(written.summary.files_written, written.summary.files_changed);
    assert.match(readFileSync(join(dir, "app.ts"), "utf8"), /adminContractId: process\.env\.ADMIN_CONTRACT_ID/);
    assert.match(readFileSync(join(dir, "app.ts"), "utf8"), /client\.admin\.withdraw_many/);
    assert.match(readFileSync(join(dir, "worker.py"), "utf8"), /^import os$/m);
    assert.match(readFileSync(join(dir, "worker.py"), "utf8"), /admin_contract_id=os\.environ\.get\("ADMIN_CONTRACT_ID"\)/);
    assert.match(readFileSync(join(dir, "worker.py"), "utf8"), /client\.admin\.core_contract\(\)/);
    assert.match(readFileSync(join(dir, "rust_client.rs"), "utf8"), /AdminReadClient::new\(Rpc\)/);
    assert.match(readFileSync(join(dir, ".env"), "utf8"), /^ADMIN_CONTRACT_ID=/m);

    const after = runMigrateCheck({ path: dir, json: true });
    assert.equal(after.ok, true, JSON.stringify(after.findings));
    const second = runMigrateCodemod({ path: dir, write: false, json: true });
    assert.equal(second.summary.files_changed, 0);
    assert.equal(second.diff, "");
    assert.ok(second.files.every((file) => file.language === "other" || file.language === "typescript" || file.language === "python" || file.language === "rust"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function startPairRpc(answers: string[]): Promise<{ url: string; close: () => Promise<void> }> {
  let calls = 0;
  const transactionData = new SorobanDataBuilder().build().toXDR("base64");
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const parsed = JSON.parse(body) as { id?: number; method?: string };
      if (parsed.method !== "simulateTransaction") {
        response.statusCode = 400;
        response.end("unsupported mock method");
        return;
      }
      const address = answers[calls % answers.length] ?? governor;
      calls += 1;
      const retval = Address.fromString(address).toScVal();
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id ?? 1,
          result: {
            latestLedger: 42,
            transactionData,
            minResourceFee: "100",
            events: [],
            results: [{ auth: [], xdr: retval.toXDR("base64") }],
          },
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock RPC failed to bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

test("migrate pair accepts a correctly wired admin contract through RPC", async () => {
  const rpcMock = await startPairRpc([coreId, governor]);
  try {
    const report = await runMigratePair({
      coreId,
      adminId,
      governor,
      rpcUrl: rpcMock.url,
      passphrase: "Test SDF Network ; September 2015",
      network: "testnet",
      json: true,
    });
    assert.equal(report.schema, MIGRATE_PAIR_SCHEMA);
    assert.equal(report.paired, true);
    assert.equal(report.admin_core_contract, coreId);
    assert.equal(report.admin_governor, governor);
    assert.ok(report.checks.every((check) => check.ok));

    const cli = await runCliAsync([
      "migrate", "pair",
      "--core-id", coreId,
      "--admin-id", adminId,
      "--governor", governor,
      "--rpc-url", rpcMock.url,
      "--json",
    ]);
    assert.equal(cli.status, 0, cli.stderr + cli.stdout);
    const parsed = JSON.parse(cli.stdout) as { paired: boolean; admin_core_contract: string };
    assert.equal(parsed.paired, true);
    assert.equal(parsed.admin_core_contract, coreId);
  } finally {
    await rpcMock.close();
  }
});

test("migrate pair rejects a mispaired admin contract and exits non-zero", async () => {
  const wrongCore = adminId;
  const rpcMock = await startPairRpc([wrongCore, governor]);
  try {
    const report = await runMigratePair({
      coreId,
      adminId,
      rpcUrl: rpcMock.url,
      passphrase: "Test SDF Network ; September 2015",
      network: "testnet",
      json: true,
    });
    assert.equal(report.paired, false);
    assert.equal(report.checks[0]?.ok, false);

    const cli = await runCliAsync([
      "migrate", "pair",
      "--core-id", coreId,
      "--admin-id", adminId,
      "--rpc-url", rpcMock.url,
      "--json",
    ]);
    assert.equal(cli.status, 1);
    const parsed = JSON.parse(cli.stdout) as { paired?: boolean };
    assert.equal(parsed.paired, false);
  } finally {
    await rpcMock.close();
  }
});
