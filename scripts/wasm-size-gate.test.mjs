// Boundary and seeded-failure tests for scripts/wasm-size-gate.mjs.
// Run with: node --test scripts/wasm-size-gate.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GATE = resolve(ROOT, 'scripts/wasm-size-gate.mjs');

const KIB = 1024;
const CORE_BUDGET = 127 * KIB; // 130,048
const ADMIN_BUDGET = 104 * KIB; // 106,496
const PROTOCOL_LIMIT = 131072;
const CORE_MEASURED = 126843;
const ADMIN_MEASURED = 98564;

function makeFixtureDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wasm-size-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSized(dir, name, bytes) {
  const path = join(dir, name);
  writeFileSync(path, Buffer.alloc(bytes));
  return path;
}

function runGate(args, env = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.WASM_SIZE_BUDGET_KB;
  delete cleanEnv.STREAM_ADMIN_WASM_SIZE_BUDGET_KB;
  delete cleanEnv.GITHUB_STEP_SUMMARY;
  return spawnSync(process.execPath, [GATE, ...args], {
    cwd: ROOT,
    env: { ...cleanEnv, ...env },
    encoding: 'utf8',
  });
}

test('default budgets match the CI values and measured sizes pass with expected headroom', (t) => {
  const dir = makeFixtureDir(t);
  const core = writeSized(dir, 'core.wasm', CORE_MEASURED);
  const admin = writeSized(dir, 'admin.wasm', ADMIN_MEASURED);
  const result = runGate(['--core-wasm', core, '--admin-wasm', admin]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`\\| core \\| ${CORE_MEASURED} bytes`));
  assert.match(result.stdout, /\| core \| .* \| 127 KB \(130048 bytes\) \| 3205 B \(3 KB\) \| OK \|/);
  assert.match(result.stdout, new RegExp(`\\| stream-admin \\| ${ADMIN_MEASURED} bytes`));
  assert.match(result.stdout, /\| stream-admin \| .* \| 104 KB \(106496 bytes\) \| 7932 B \(7 KB\) \| OK \|/);
  assert.match(result.stdout, /core Wasm size 126843 bytes is within the 127 KB budget\./);
  assert.match(result.stdout, /stream-admin Wasm size 98564 bytes is within the 104 KB budget\./);
});

test('size exactly at budget passes for both contracts', (t) => {
  const dir = makeFixtureDir(t);
  const core = writeSized(dir, 'core.wasm', CORE_BUDGET);
  const admin = writeSized(dir, 'admin.wasm', ADMIN_BUDGET);
  const result = runGate(['--core-wasm', core, '--admin-wasm', admin]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| core \| .* \| 127 KB \(130048 bytes\) \| 0 B \(0 KB\) \| OK \|/);
  assert.match(result.stdout, /\| stream-admin \| .* \| 104 KB \(106496 bytes\) \| 0 B \(0 KB\) \| OK \|/);
});

test('one byte over the stream-admin budget fails with an actionable message', (t) => {
  const dir = makeFixtureDir(t);
  const core = writeSized(dir, 'core.wasm', CORE_MEASURED);
  const admin = writeSized(dir, 'admin.wasm', ADMIN_BUDGET + 1);
  const result = runGate(['--core-wasm', core, '--admin-wasm', admin]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /\| stream-admin \| .* \| OVER BUDGET \|/);
  assert.match(
    result.stderr,
    /over the 104 KB budget \(106496 bytes\)\. Check for dependency bloat or bump the budget deliberately \(see docs\/WASM_SIZE\.md\)\./,
  );
});

test('one byte over the core budget fails with an actionable message', (t) => {
  const dir = makeFixtureDir(t);
  const core = writeSized(dir, 'core.wasm', CORE_BUDGET + 1);
  const admin = writeSized(dir, 'admin.wasm', ADMIN_MEASURED);
  const result = runGate(['--core-wasm', core, '--admin-wasm', admin]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /\| core \| .* \| OVER BUDGET \|/);
  assert.match(result.stderr, /over the 127 KB budget \(130048 bytes\)/);
});

test('seeded over-budget run (temporarily lowered admin budget) fails', (t) => {
  const dir = makeFixtureDir(t);
  const core = writeSized(dir, 'core.wasm', CORE_MEASURED);
  const admin = writeSized(dir, 'admin.wasm', ADMIN_MEASURED);
  const result = runGate(['--core-wasm', core, '--admin-wasm', admin], {
    STREAM_ADMIN_WASM_SIZE_BUDGET_KB: '96',
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /\| core \| .* \| OK \|/);
  assert.match(result.stdout, /\| stream-admin \| .* \| 96 KB \(98304 bytes\) \| -260 B \(0 KB\) \| OVER BUDGET \|/);
  assert.match(result.stderr, /over the 96 KB budget \(98304 bytes\)/);
});

test('missing stream-admin artifact fails with a build instruction, never silently passes', (t) => {
  const dir = makeFixtureDir(t);
  const core = writeSized(dir, 'core.wasm', CORE_MEASURED);
  const missing = join(dir, 'stream_admin.wasm');
  const result = runGate(['--core-wasm', core, '--admin-wasm', missing]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /\| core \| .* \| OK \|/);
  assert.match(result.stdout, /\| stream-admin \| missing \| .* \| MISSING \|/);
  assert.match(result.stderr, /is missing\. Build it first: \(cd contracts\/stream-admin && stellar contract build\)/);
});

test('missing core artifact fails with a build instruction', (t) => {
  const dir = makeFixtureDir(t);
  const admin = writeSized(dir, 'admin.wasm', ADMIN_MEASURED);
  const missing = join(dir, 'streampay_contract.wasm');
  const result = runGate(['--core-wasm', missing, '--admin-wasm', admin]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is missing\. Build it first: \(cd contracts\/streaming-payments && stellar contract build\)/);
});

test('protocol limit is enforced independently of the budgets', (t) => {
  const dir = makeFixtureDir(t);
  const core = writeSized(dir, 'core.wasm', CORE_BUDGET);
  const admin = writeSized(dir, 'admin.wasm', PROTOCOL_LIMIT + 1);
  const result = runGate([
    '--core-wasm',
    core,
    '--admin-wasm',
    admin,
    '--admin-budget-kb',
    '200',
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /\| stream-admin \| .* \| OVER PROTOCOL LIMIT \|/);
  assert.match(result.stderr, /over the Soroban contract-code limit of 131072 bytes\. This build cannot be deployed/);
});

test('protocol limit boundary: exactly 131072 bytes is not a protocol violation', (t) => {
  const dir = makeFixtureDir(t);
  const core = writeSized(dir, 'core.wasm', CORE_BUDGET);
  const admin = writeSized(dir, 'admin.wasm', PROTOCOL_LIMIT);
  const result = runGate([
    '--core-wasm',
    core,
    '--admin-wasm',
    admin,
    '--admin-budget-kb',
    '128',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /contract-code limit/);
});

test('invalid budget option exits 2', () => {
  const result = runGate(['--admin-budget-kb', '0']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /invalid STREAM_ADMIN_WASM_SIZE_BUDGET_KB/);
});
