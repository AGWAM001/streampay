#!/usr/bin/env node
// Size gate for both deployed StreamPay contract Wasms (core + stream-admin).
//
// Measures the release artifacts already built by `stellar contract build`
// (or builds them with --build), prints one size/budget/headroom table, and
// exits non-zero if either contract is missing, over its budget, or over
// Soroban's 131,072-byte contract-code protocol limit.
//
// Boundary semantics match the core CI gate in .github/workflows/ci.yml:
// a Wasm whose size is exactly equal to its budget PASSES; one byte over
// FAILS. The protocol limit is checked independently of the budgets so
// raising a budget can never hide an undeployable build. This script uses no
// network and no external dependencies.
//
// Budgets (KB) can be overridden deliberately with environment variables
// (WASM_SIZE_BUDGET_KB for core, STREAM_ADMIN_WASM_SIZE_BUDGET_KB for
// stream-admin) or the flags below. See docs/WASM_SIZE.md before changing one.
//
// Usage:
//   node scripts/wasm-size-gate.mjs
//   node scripts/wasm-size-gate.mjs --build
//   node scripts/wasm-size-gate.mjs --core-wasm <path> --admin-wasm <path> \
//     --core-budget-kb <n> --admin-budget-kb <n>

import { appendFileSync, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROTOCOL_LIMIT_BYTES = 131072;

const CONTRACTS = [
  {
    key: 'core',
    label: 'core',
    wasmFile: 'streampay_contract.wasm',
    crate: 'contracts/streaming-payments',
    budgetEnv: 'WASM_SIZE_BUDGET_KB',
    defaultBudgetKb: 127,
  },
  {
    key: 'admin',
    label: 'stream-admin',
    wasmFile: 'stream_admin.wasm',
    crate: 'contracts/stream-admin',
    budgetEnv: 'STREAM_ADMIN_WASM_SIZE_BUDGET_KB',
    defaultBudgetKb: 104,
  },
];

const USAGE = `usage: node scripts/wasm-size-gate.mjs [options]

Options:
  --build                 Build both contracts with "stellar contract build" first
  --core-wasm <path>      Override the core Wasm path (default: target/wasm32v1-none/release/streampay_contract.wasm)
  --admin-wasm <path>     Override the stream-admin Wasm path (default: target/wasm32v1-none/release/stream_admin.wasm)
  --core-budget-kb <n>    Override the core budget in KB (default: $WASM_SIZE_BUDGET_KB or 127)
  --admin-budget-kb <n>   Override the stream-admin budget in KB (default: $STREAM_ADMIN_WASM_SIZE_BUDGET_KB or 104)
  -h, --help              Show this help

Exit status: 0 only when both artifacts exist and fit their budgets and the
Soroban protocol limit. A size exactly equal to the budget passes; budget + 1
byte fails.`;

function failOption(message) {
  console.error(`wasm-size-gate: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

const overrides = { coreWasm: null, adminWasm: null, coreBudgetKb: null, adminBudgetKb: null };
let build = false;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  const nextValue = () => {
    if (i + 1 >= argv.length) failOption(`${arg} requires a value`);
    return argv[++i];
  };
  switch (arg) {
    case '--build':
      build = true;
      break;
    case '--core-wasm':
      overrides.coreWasm = nextValue();
      break;
    case '--admin-wasm':
      overrides.adminWasm = nextValue();
      break;
    case '--core-budget-kb':
      overrides.coreBudgetKb = nextValue();
      break;
    case '--admin-budget-kb':
      overrides.adminBudgetKb = nextValue();
      break;
    case '-h':
    case '--help':
      console.log(USAGE);
      process.exit(0);
      break;
    default:
      failOption(`unknown option: ${arg}`);
  }
}

function parseBudgetKb(raw, source) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    failOption(`invalid ${source} budget: ${JSON.stringify(raw)} (expected a positive whole number of KB)`);
  }
  return value;
}

function displayPath(absPath) {
  const rel = relative(ROOT, absPath);
  return rel && !rel.startsWith('..') ? rel : absPath;
}

if (build) {
  for (const contract of CONTRACTS) {
    console.log(`Building ${contract.label}: (cd ${contract.crate} && stellar contract build)`);
    const result = spawnSync('stellar', ['contract', 'build'], {
      cwd: resolve(ROOT, contract.crate),
      stdio: 'inherit',
    });
    if (result.error) {
      console.error(
        `::error::could not run stellar contract build for ${contract.label}: ${result.error.message}. Install the pinned CLI with 'bash scripts/install_stellar_cli.sh'.`,
      );
      process.exit(1);
    }
    if (result.status !== 0) {
      console.error(
        `::error::stellar contract build failed for ${contract.label} (exit ${result.status}). Fix the build before checking its size.`,
      );
      process.exit(result.status ?? 1);
    }
  }
}

const rows = [];
const problems = [];

for (const contract of CONTRACTS) {
  const envBudget = process.env[contract.budgetEnv];
  const override = contract.key === 'core' ? overrides.coreBudgetKb : overrides.adminBudgetKb;
  const rawBudget =
    override ?? (envBudget !== undefined && envBudget !== '' ? envBudget : contract.defaultBudgetKb);
  const budgetKb = parseBudgetKb(rawBudget, `${contract.budgetEnv} (${contract.label})`);
  const budgetBytes = budgetKb * 1024;

  const overridePath = contract.key === 'core' ? overrides.coreWasm : overrides.adminWasm;
  const wasmPath = overridePath
    ? isAbsolute(overridePath)
      ? overridePath
      : resolve(process.cwd(), overridePath)
    : resolve(ROOT, 'target/wasm32v1-none/release', contract.wasmFile);
  const relPath = displayPath(wasmPath);

  let size = null;
  if (!existsSync(wasmPath) || !statSync(wasmPath).isFile()) {
    problems.push({
      type: 'missing',
      contract,
      relPath,
      message: `${relPath} is missing. Build it first: (cd ${contract.crate} && stellar contract build) — or rerun this gate with --build.`,
    });
  } else {
    size = statSync(wasmPath).size;
    if (size > PROTOCOL_LIMIT_BYTES) {
      problems.push({
        type: 'protocol',
        contract,
        relPath,
        message: `${relPath} is ${size} bytes, over the Soroban contract-code limit of ${PROTOCOL_LIMIT_BYTES} bytes. This build cannot be deployed; the fix is to remove contract surface (see docs/WASM_SIZE.md), not to raise a budget.`,
      });
    } else if (size > budgetBytes) {
      problems.push({
        type: 'budget',
        contract,
        relPath,
        message: `${relPath} is ${size} bytes, over the ${budgetKb} KB budget (${budgetBytes} bytes). Check for dependency bloat or bump the budget deliberately (see docs/WASM_SIZE.md).`,
      });
    }
  }

  rows.push({ contract, size, budgetKb, budgetBytes });
}

const tableLines = [
  '| Contract | Size | Budget | Headroom | Status |',
  '| --- | --- | --- | --- | --- |',
];

for (const row of rows) {
  const { contract, size, budgetKb, budgetBytes } = row;
  const problem = problems.find((p) => p.contract.key === contract.key);
  const sizeCell = size === null ? 'missing' : `${size} bytes (${Math.floor(size / 1024)} KB)`;
  const budgetCell = `${budgetKb} KB (${budgetBytes} bytes)`;
  const headroomCell =
    size === null
      ? '-'
      : `${budgetBytes - size} B (${Math.trunc((budgetBytes - size) / 1024)} KB)`;
  const status = !problem
    ? 'OK'
    : problem.type === 'missing'
      ? 'MISSING'
      : problem.type === 'protocol'
        ? 'OVER PROTOCOL LIMIT'
        : 'OVER BUDGET';
  tableLines.push(`| ${contract.label} | ${sizeCell} | ${budgetCell} | ${headroomCell} | ${status} |`);
}

console.log('### Contract Wasm size');
console.log('');
for (const line of tableLines) console.log(line);

if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    ['### Contract Wasm sizes (core + stream-admin)', '', ...tableLines, ''].join('\n'),
  );
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`::error::${problem.message}`);
  process.exit(1);
}

for (const row of rows) {
  console.log(
    `${row.contract.label} Wasm size ${row.size} bytes is within the ${row.budgetKb} KB budget.`,
  );
}
