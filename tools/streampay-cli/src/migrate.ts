/**
 * Core+admin migration toolkit (#823): `migrate check`, `migrate codemod`, and
 * `migrate pair`.
 *
 * The method -> contract routing table comes from the generated
 * `sdks/spec/routing.json`, so it cannot drift from the spec.
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Account,
  Contract,
  StrKey,
  TransactionBuilder,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";

export const MIGRATE_CHECK_SCHEMA = "streampay-migrate-check/v1";
export const MIGRATE_CODEMOD_SCHEMA = "streampay-migrate-codemod/v1";
export const MIGRATE_PAIR_SCHEMA = "streampay-migrate-pair/v1";
export const ROUTING_SCHEMA = "streampay-routing/v1";

export type MigrateErrorCode = "usage" | "rpc" | "io";

export class MigrateError extends Error {
  readonly code: MigrateErrorCode;

  constructor(message: string, code: MigrateErrorCode = "usage") {
    super(message);
    this.name = "MigrateError";
    this.code = code;
  }
}

export interface RoutingContract {
  label: string;
  name: string;
  crate: string;
  version: string;
  description: string;
}

export interface RoutingMethod {
  contracts: string[];
  mutating: boolean;
}

export interface RoutingTable {
  schema: string;
  spec_fingerprint: string;
  contracts: Record<string, RoutingContract>;
  methods: Record<string, RoutingMethod>;
  core_only_methods: string[];
  admin_only_methods: string[];
  shared_methods: string[];
}

export interface MigrateFinding {
  file: string;
  line: number;
  severity: "error" | "warning";
  code: string;
  message: string;
  suggestion: string;
  method?: string;
}

export interface MigrateFileStatus {
  path: string;
  status: "ok" | "needs_migration";
  findings: number;
}

export interface MigrateCheckReport {
  schema: string;
  routing_schema: string;
  spec_fingerprint: string;
  path: string;
  ok: boolean;
  summary: {
    files_scanned: number;
    files_with_findings: number;
    errors: number;
    warnings: number;
  };
  files: MigrateFileStatus[];
  findings: MigrateFinding[];
  text?: string;
}

export interface CodemodFileResult {
  path: string;
  language: "typescript" | "python" | "rust" | "other";
  changed: boolean;
  status: "changed" | "unchanged" | "written";
  diff?: string;
}

export interface MigrateCodemodReport {
  schema: string;
  routing_schema: string;
  spec_fingerprint: string;
  path: string;
  ok: boolean;
  dry_run: boolean;
  written: boolean;
  summary: {
    files_scanned: number;
    files_changed: number;
    files_written: number;
  };
  files: CodemodFileResult[];
  diff: string;
  warnings: string[];
  text?: string;
}

export interface PairCheck {
  name: string;
  ok: boolean;
  actual: string;
  expected: string | null;
}

export interface MigratePairReport {
  schema: string;
  routing_schema: string;
  spec_fingerprint: string;
  network: string;
  rpc_url: string;
  core_id: string;
  admin_id: string;
  paired: boolean;
  admin_core_contract: string;
  admin_governor: string;
  checks: PairCheck[];
  text?: string;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "coverage",
  "target",
  "vendor",
  "__pycache__",
]);

const SCAN_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".toml",
  ".json",
  ".yaml",
  ".yml",
  ".sh",
]);

const MAX_SCAN_BYTES = 512 * 1024;

const CORE_ID_KEY =
  /\b(STREAMING_CONTRACT_ID|STREAMPAY_CONTRACT_ID|NEXT_PUBLIC_STREAMING_CONTRACT_ID|NEXT_PUBLIC_CONTRACT_ID|VITE_STREAMING_CONTRACT_ID|VITE_CONTRACT_ID|CONTRACT_ID|streamingContractId|contractId|streaming_contract_id|contract_id)\b/;
const ADMIN_ID_KEY =
  /\b(ADMIN_CONTRACT_ID|STREAM_ADMIN_CONTRACT_ID|NEXT_PUBLIC_ADMIN_CONTRACT_ID|VITE_ADMIN_CONTRACT_ID|adminContractId|admin_contract_id|admin_contract)\b/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function languageOf(filePath: string): CodemodFileResult["language"] {
  const extension = extname(filePath).toLowerCase();
  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(extension)) return "typescript";
  if (extension === ".py") return "python";
  if (extension === ".rs") return "rust";
  return "other";
}

function isScannable(fileName: string): boolean {
  if (fileName.startsWith(".env")) return true;
  return SCAN_EXTENSIONS.has(extname(fileName).toLowerCase());
}

function collectFiles(target: string): string[] {
  if (!existsSync(target)) throw new MigrateError(`path does not exist: ${target}`, "usage");
  const stats = statSync(target);
  if (stats.isFile()) return isScannable(basename(target)) ? [target] : [];
  const files: string[] = [];
  const visit = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        visit(join(directory, entry.name));
      } else if (entry.isFile() && isScannable(entry.name)) {
        const fullPath = join(directory, entry.name);
        if (statSync(fullPath).size <= MAX_SCAN_BYTES) files.push(fullPath);
      }
    }
  };
  visit(target);
  return files;
}

function relativePath(root: string, filePath: string): string {
  const rel = relative(root, filePath) || basename(filePath);
  return rel.split(sep).join("/");
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text[cursor] === "\n") line += 1;
  }
  return line;
}

interface CallSpan {
  open: number;
  close: number;
}

function findCallEnd(text: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== null) {
      if (char === "\\") {
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== null) {
      if (char === "\\") {
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

export function resolveRoutingTablePath(explicitPath?: string): string {
  if (explicitPath) return resolve(explicitPath);
  if (process.env.STREAMPAY_ROUTING_TABLE) return resolve(process.env.STREAMPAY_ROUTING_TABLE);
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, "../../../sdks/spec/routing.json"),
    resolve(process.cwd(), "sdks/spec/routing.json"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new MigrateError(
    "routing table not found; pass --routing <path> or regenerate with sdks/generator/generate.py",
    "io"
  );
}

export function loadRoutingTable(explicitPath?: string): RoutingTable {
  const path = resolveRoutingTablePath(explicitPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new MigrateError(`cannot read routing table ${path}: ${(error as Error).message}`, "io");
  }
  const table = parsed as Partial<RoutingTable>;
  if (
    !table ||
    table.schema !== ROUTING_SCHEMA ||
    typeof table.spec_fingerprint !== "string" ||
    !Array.isArray(table.core_only_methods) ||
    !Array.isArray(table.admin_only_methods) ||
    !Array.isArray(table.shared_methods) ||
    typeof table.methods !== "object" ||
    table.methods === null
  ) {
    throw new MigrateError(`routing table ${path} does not match ${ROUTING_SCHEMA}`, "io");
  }
  return table as RoutingTable;
}

function deriveSets(table: RoutingTable): { adminOnly: Set<string>; coreOnly: Set<string>; shared: Set<string> } {
  const adminOnly = new Set<string>();
  const coreOnly = new Set<string>();
  const shared = new Set<string>();
  for (const [name, entry] of Object.entries(table.methods)) {
    const contracts = Array.isArray(entry.contracts) ? entry.contracts : [];
    if (contracts.length > 1) shared.add(name);
    else if (contracts[0] === "admin") adminOnly.add(name);
    else if (contracts[0] === "core") coreOnly.add(name);
  }
  return { adminOnly, coreOnly, shared };
}

function scanFile(
  text: string,
  relPath: string,
  adminOnly: Set<string>
): MigrateFinding[] {
  const findings: MigrateFinding[] = [];
  const seen = new Set<string>();
  const language = languageOf(relPath);
  const add = (finding: MigrateFinding): void => {
    const key = `${finding.line}:${finding.code}:${finding.method ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(finding);
  };

  const hasAdminConfig = ADMIN_ID_KEY.test(text);
  const coreMatch = CORE_ID_KEY.exec(text);
  if (coreMatch && !hasAdminConfig) {
    add({
      file: relPath,
      line: lineAt(text, coreMatch.index),
      severity: "warning",
      code: "legacy_single_contract_config",
      message: `config defines ${coreMatch[1]} but no admin contract id`,
      suggestion:
        "Add an admin contract id setting (ADMIN_CONTRACT_ID or adminContractId) next to the core id.",
    });
  }

  if (language === "typescript") {
    const pattern = /new\s+StreamPayClient\s*\(/g;
    for (const match of text.matchAll(pattern)) {
      const open = (match.index ?? 0) + match[0].length - 1;
      const close = findCallEnd(text, open);
      const inner = close === -1 ? "" : text.slice(open + 1, close);
      if (!inner.includes("adminContractId")) {
        add({
          file: relPath,
          line: lineAt(text, match.index ?? 0),
          severity: "error",
          code: "missing_admin_contract_option",
          message: "StreamPayClient is constructed without adminContractId",
          suggestion: "Pass adminContractId: process.env.ADMIN_CONTRACT_ID to StreamPayClient.",
        });
      }
    }
  }

  if (language === "python") {
    const pattern = /(?<![\w.])Client\s*\(/g;
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? 0;
      const prefix = text.slice(Math.max(0, index - 10), index);
      if (/\b(?:class|def)\s+$/.test(prefix)) continue;
      const open = index + match[0].length - 1;
      const close = findCallEnd(text, open);
      const inner = close === -1 ? "" : text.slice(open + 1, close);
      if (!inner.includes("admin_contract_id")) {
        add({
          file: relPath,
          line: lineAt(text, index),
          severity: "error",
          code: "missing_admin_contract_option",
          message: "Client is constructed without admin_contract_id",
          suggestion:
            'Pass admin_contract_id=os.environ.get("ADMIN_CONTRACT_ID") to Client.',
        });
      }
    }
  }

  if (language === "rust") {
    const adminVars = new Set<string>();
    const bindingPattern = /\blet\s+(?:mut\s+)?([A-Za-z_][\w]*)\s*=\s*(ReadClient|AdminReadClient)::new\s*\(/g;
    for (const match of text.matchAll(bindingPattern)) {
      const variable = match[1];
      const kind = match[2];
      if (!variable) continue;
      if (kind === "AdminReadClient") {
        adminVars.add(variable);
        continue;
      }
      const usagePattern = new RegExp(`\\b${escapeRegExp(variable)}\\s*\\.\\s*([a-z_][a-z0-9_]*)\\s*\\(`, "g");
      const after = text.slice((match.index ?? 0) + match[0].length);
      for (const usage of after.matchAll(usagePattern)) {
        const method = usage[1];
        if (method && adminOnly.has(method)) {
          add({
            file: relPath,
            line: lineAt(text, match.index ?? 0),
            severity: "error",
            code: "admin_method_on_core_client",
            message: `ReadClient "${variable}" is used for admin-only method "${method}"`,
            suggestion: `Use AdminReadClient for "${method}" and point it at the admin contract.`,
            method,
          });
        }
      }
    }
  }

  const callPattern = /(?<![.\w$])([A-Za-z_$][\w$]*)\s*\.\s*([a-z_][a-z0-9_]*)\s*\(/g;
  const skipReceivers = new Set(["self", "cls", "super", "this"]);
  for (const match of text.matchAll(callPattern)) {
    const receiver = match[1] ?? "";
    const method = match[2] ?? "";
    if (!adminOnly.has(method)) continue;
    if (skipReceivers.has(receiver)) continue;
    if (/admin/i.test(receiver)) continue;
    if (language === "rust" && receiverIsAdminRustClient(text, receiver, match.index ?? 0)) continue;
    add({
      file: relPath,
      line: lineAt(text, match.index ?? 0),
      severity: "error",
      code: "admin_method_requires_admin_contract",
      message: `"${method}" is an admin-contract method but is called on "${receiver}" without admin routing`,
      suggestion:
        language === "typescript"
          ? `Route the call through "${receiver}.admin.${method}()" or the admin contract client.`
          : `Call "${method}" against the admin contract with AdminReadClient / the admin client.`,
      method,
    });
  }

  const rawCallPattern = /\.(?:call|invoke)\s*\(\s*["'`]([a-z_][a-z0-9_]*)["'`]/g;
  for (const match of text.matchAll(rawCallPattern)) {
    const method = match[1] ?? "";
    if (!adminOnly.has(method)) continue;
    add({
      file: relPath,
      line: lineAt(text, match.index ?? 0),
      severity: "error",
      code: "admin_method_on_raw_call",
      message: `raw contract call targets admin-only method "${method}"`,
      suggestion: "Send the call to the admin contract id, or use the SDK admin client.",
      method,
    });
  }

  return findings;
}

function receiverIsAdminRustClient(text: string, receiver: string, callIndex: number): boolean {
  const before = text.slice(0, callIndex);
  const binding = new RegExp(
    `\\blet\\s+(?:mut\\s+)?${escapeRegExp(receiver)}\\s*=\\s*AdminReadClient::new\\s*\\(`,
    "g"
  );
  return [...before.matchAll(binding)].length > 0;
}

function scan(path: string): { files: string[]; root: string } {
  const target = resolve(path);
  const stats = statSync(target);
  const root = stats.isDirectory() ? target : dirname(target);
  return { files: collectFiles(target), root };
}

export function runMigrateCheck(options: {
  path: string;
  routing?: string;
  json?: boolean;
}): MigrateCheckReport {
  const table = loadRoutingTable(options.routing);
  const { adminOnly } = deriveSets(table);
  const { files, root } = scan(options.path);
  const findings: MigrateFinding[] = [];
  const statuses: MigrateFileStatus[] = [];
  for (const file of files) {
    const relPath = relativePath(root, file);
    const text = readFileSync(file, "utf8");
    const fileFindings = scanFile(text, relPath, adminOnly);
    findings.push(...fileFindings);
    statuses.push({
      path: relPath,
      status: fileFindings.length > 0 ? "needs_migration" : "ok",
      findings: fileFindings.length,
    });
  }
  const errors = findings.filter((finding) => finding.severity === "error").length;
  const warnings = findings.filter((finding) => finding.severity === "warning").length;
  const report: MigrateCheckReport = {
    schema: MIGRATE_CHECK_SCHEMA,
    routing_schema: table.schema,
    spec_fingerprint: table.spec_fingerprint,
    path: resolve(options.path),
    ok: findings.length === 0,
    summary: {
      files_scanned: files.length,
      files_with_findings: statuses.filter((status) => status.status === "needs_migration").length,
      errors,
      warnings,
    },
    files: statuses,
    findings,
  };
  if (!options.json) report.text = renderCheckReport(report);
  return report;
}

export function renderCheckReport(report: MigrateCheckReport): string {
  const lines = [
    `Migration check: ${report.path}`,
    `Routing table: ${report.routing_schema} (spec sha256 ${report.spec_fingerprint})`,
    `Files scanned: ${report.summary.files_scanned}; with findings: ${report.summary.files_with_findings}; errors: ${report.summary.errors}; warnings: ${report.summary.warnings}`,
  ];
  for (const status of report.files) {
    lines.push(`${status.status === "ok" ? "OK" : "FAIL"} ${status.path}`);
    for (const finding of report.findings.filter((item) => item.file === status.path)) {
      lines.push(`  line ${finding.line} [${finding.severity}] ${finding.code}: ${finding.message}`);
      lines.push(`    hint: ${finding.suggestion}`);
    }
  }
  lines.push(report.ok ? "Result: PASS" : "Result: FAIL (migration needed)");
  return lines.join("\n");
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function applyEdits(text: string, edits: TextEdit[]): string {
  let output = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }
  return output;
}

function rewriteTs(text: string, adminOnly: Set<string>): string {
  const edits: TextEdit[] = [];
  for (const method of adminOnly) {
    const pattern = new RegExp(
      `(?<![.\\w$])([A-Za-z_$][\\w$]*)\\s*\\.\\s*${escapeRegExp(method)}\\s*\\(`,
      "g"
    );
    for (const match of text.matchAll(pattern)) {
      const receiver = match[1] ?? "";
      if (/admin/i.test(receiver)) continue;
      const start = match.index ?? 0;
      const replacement = match[0].replace(
        new RegExp(`([A-Za-z_$][\\w$]*)(\\s*\\.\\s*)${escapeRegExp(method)}`),
        `$1$2admin.${method}`
      );
      edits.push({ start, end: start + match[0].length, replacement });
    }
  }
  const clientPattern = /new\s+StreamPayClient\s*\(/g;
  const clientMatches = [...text.matchAll(clientPattern)];
  for (const match of clientMatches) {
    const start = match.index ?? 0;
    const open = start + match[0].length - 1;
    const close = findCallEnd(text, open);
    if (close === -1) continue;
    const inner = text.slice(open + 1, close);
    if (inner.includes("adminContractId")) continue;
    const braceOpen = inner.indexOf("{");
    if (braceOpen === -1) continue;
    const braceClose = findMatchingBrace(inner, braceOpen);
    if (braceClose === -1) continue;
    const body = inner.slice(braceOpen + 1, braceClose);
    const beforeObject = inner.slice(0, braceOpen);
    if (body.includes("adminContractId")) continue;
    let newBody: string;
    if (body.trim() === "") {
      newBody = " adminContractId: process.env.ADMIN_CONTRACT_ID ";
    } else if (body.includes("\n")) {
      const firstPropLine = body.split("\n").find((line) => line.trim().length > 0) ?? "";
      const indent = /^\s*/.exec(firstPropLine)?.[0] ?? "  ";
      newBody = `\n${indent}adminContractId: process.env.ADMIN_CONTRACT_ID,${body}`;
    } else {
      const trimmed = body.trim().replace(/,\s*$/, "");
      newBody = ` ${trimmed}, adminContractId: process.env.ADMIN_CONTRACT_ID `;
    }
    const objectStart = open + 1 + beforeObject.length + braceOpen + 1;
    const objectEnd = open + 1 + beforeObject.length + braceClose;
    edits.push({ start: objectStart, end: objectEnd, replacement: newBody });
  }
  return applyEdits(text, edits);
}

function ensurePythonImportOs(text: string): string {
  if (/^\s*import\s+os\b/m.test(text) || /^\s*from\s+os\s+import\b/m.test(text)) return text;
  const docMatch = /^\s*(?:""".*?"""|'''.*?''')\s*\n/s.exec(text);
  let insertAt = 0;
  if (docMatch) {
    insertAt = docMatch[0].length;
  }
  const futurePattern = /^\s*from\s+__future__\s+import\s+[^\n]+\n/gm;
  for (const future of text.matchAll(futurePattern)) {
    insertAt = Math.max(insertAt, (future.index ?? 0) + future[0].length);
  }
  return `${text.slice(0, insertAt)}import os\n${text.slice(insertAt)}`;
}

function rewritePython(text: string, adminOnly: Set<string>): string {
  const edits: TextEdit[] = [];
  for (const method of adminOnly) {
    const callPattern = new RegExp(
      `(?<![.\\w$])([A-Za-z_][\\w]*)\\s*\\.\\s*${escapeRegExp(method)}\\s*\\(`,
      "g"
    );
    for (const match of text.matchAll(callPattern)) {
      const receiver = match[1] ?? "";
      if (/admin/i.test(receiver) || ["self", "cls", "super"].includes(receiver)) continue;
      const start = match.index ?? 0;
      const replacement = match[0].replace(
        new RegExp(`([A-Za-z_][\\w]*)(\\s*\\.\\s*)${escapeRegExp(method)}`),
        `$1$2admin.${method}`
      );
      edits.push({ start, end: start + match[0].length, replacement });
    }
  }
  const pattern = /(?<![\w.])Client\s*\(/g;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    const prefix = text.slice(Math.max(0, index - 10), index);
    if (/\b(?:class|def)\s+$/.test(prefix)) continue;
    const open = index + match[0].length - 1;
    const close = findCallEnd(text, open);
    if (close === -1) continue;
    const inner = text.slice(open + 1, close);
    if (inner.includes("admin_contract_id")) continue;
    let newInner: string;
    if (inner.includes("\n")) {
      const nextLines = inner.split("\n");
      const firstArg = nextLines.find((line) => line.trim().length > 0) ?? "";
      const argIndent = /^\s*/.exec(firstArg)?.[0] ?? "    ";
      newInner = `\n${argIndent}admin_contract_id=os.environ.get("ADMIN_CONTRACT_ID"),${inner}`;
    } else if (inner.trim() === "") {
      newInner = 'admin_contract_id=os.environ.get("ADMIN_CONTRACT_ID")';
    } else {
      const trimmed = inner.trim().replace(/,\s*$/, "");
      newInner = `${trimmed}, admin_contract_id=os.environ.get("ADMIN_CONTRACT_ID")`;
    }
    edits.push({ start: open + 1, end: close, replacement: newInner });
  }
  let output = applyEdits(text, edits);
  if (edits.length > 0) output = ensurePythonImportOs(output);
  return output;
}

function rewriteRust(
  text: string,
  adminOnly: Set<string>,
  shared: Set<string>,
  warnings: string[],
  relPath: string
): string {
  const edits: TextEdit[] = [];
  const bindingPattern = /\blet\s+(?:mut\s+)?([A-Za-z_][\w]*)\s*=\s*ReadClient::new\s*\(/g;
  for (const match of text.matchAll(bindingPattern)) {
    const variable = match[1] ?? "";
    if (!variable) continue;
    const usagePattern = new RegExp(`\\b${escapeRegExp(variable)}\\s*\\.\\s*([a-z_][a-z0-9_]*)\\s*\\(`, "g");
    const after = text.slice((match.index ?? 0) + match[0].length);
    const methods = new Set<string>();
    for (const usage of after.matchAll(usagePattern)) {
      if (usage[1]) methods.add(usage[1]);
    }
    const usesAdmin = [...methods].some((method) => adminOnly.has(method));
    if (!usesAdmin) continue;
    const usesCore = [...methods].some((method) => !adminOnly.has(method) && !shared.has(method));
    if (usesCore) {
      warnings.push(
        `${relPath}: skipped ReadClient "${variable}" because it calls both core and admin methods; split it by hand.`
      );
      continue;
    }
    const start = (match.index ?? 0) + match[0].indexOf("ReadClient");
    edits.push({
      start,
      end: start + "ReadClient".length,
      replacement: "AdminReadClient",
    });
  }
  return applyEdits(text, edits);
}

interface DiffOp {
  type: " " | "-" | "+";
  line: string;
}

function lineDiff(oldLines: string[], newLines: string[]): DiffOp[] {
  const n = oldLines.length;
  const m = newLines.length;
  if (n * m > 1_000_000) {
    return [
      ...oldLines.map((line) => ({ type: "-" as const, line })),
      ...newLines.map((line) => ({ type: "+" as const, line })),
    ];
  }
  const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = table[i]!;
    const next = table[i + 1]!;
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] = oldLines[i] === newLines[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: " ", line: oldLines[i]! });
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      ops.push({ type: "-", line: oldLines[i]! });
      i += 1;
    } else {
      ops.push({ type: "+", line: newLines[j]! });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: "-", line: oldLines[i]! });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: "+", line: newLines[j]! });
    j += 1;
  }
  return ops;
}

function unifiedDiff(relPath: string, oldText: string, newText: string): string {
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  const ops = lineDiff(oldLines, newLines);
  const context = 3;
  const changed = ops
    .map((op, index) => (op.type !== " " ? index : -1))
    .filter((index) => index >= 0);
  if (changed.length === 0) return "";
  const ranges: Array<[number, number]> = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length - 1, index + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  const lines = [`--- a/${relPath}`, `+++ b/${relPath}`];
  let oldLine = 1;
  let newLine = 1;
  let opIndex = 0;
  for (const [start, end] of ranges) {
    while (opIndex < start) {
      const op = ops[opIndex]!;
      if (op.type !== "+") oldLine += 1;
      if (op.type !== "-") newLine += 1;
      opIndex += 1;
    }
    const hunkOps = ops.slice(start, end + 1);
    const oldCount = hunkOps.filter((op) => op.type !== "+").length;
    const newCount = hunkOps.filter((op) => op.type !== "-").length;
    lines.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`);
    for (const op of hunkOps) lines.push(`${op.type}${op.line}`);
    for (const op of hunkOps) {
      if (op.type !== "+") oldLine += 1;
      if (op.type !== "-") newLine += 1;
    }
    opIndex = end + 1;
  }
  return `${lines.join("\n")}\n`;
}

function rewriteEnv(text: string): string {
  if (ADMIN_ID_KEY.test(text)) return text;
  const coreLine = /^(\s*(?:export\s+)?)(STREAMING_CONTRACT_ID|STREAMPAY_CONTRACT_ID|CONTRACT_ID)=[^\n]*$/m.exec(text);
  if (!coreLine) return text;
  const insertion = `${coreLine[1] ?? ""}ADMIN_CONTRACT_ID=<admin-contract-id>`;
  const start = (coreLine.index ?? 0) + coreLine[0].length;
  return `${text.slice(0, start)}\n${insertion}${text.slice(start)}`;
}

function matchesLanguage(filePath: string, language: string | undefined): boolean {
  if (!language || language === "all") return true;
  const actual = languageOf(filePath);
  if (actual === "other") return false;
  if (language === actual) return true;
  if (language === "ts" && actual === "typescript") return true;
  if (language === "py" && actual === "python") return true;
  if (language === "rs" && actual === "rust") return true;
  return false;
}

export function runMigrateCodemod(options: {
  path: string;
  routing?: string;
  write?: boolean;
  language?: string;
  json?: boolean;
}): MigrateCodemodReport {
  const language = options.language ?? "all";
  if (!["all", "typescript", "python", "rust", "ts", "py", "rs"].includes(language)) {
    throw new MigrateError("--language must be all, typescript, python, or rust", "usage");
  }
  const table = loadRoutingTable(options.routing);
  const { adminOnly, shared } = deriveSets(table);
  const { files, root } = scan(options.path);
  const write = options.write === true;
  const results: CodemodFileResult[] = [];
  const warnings: string[] = [];
  const diffs: string[] = [];
  for (const file of files) {
    if (!matchesLanguage(file, language)) continue;
    const relPath = relativePath(root, file);
    const original = readFileSync(file, "utf8");
    let updated = original;
    const kind = languageOf(file);
    if (basename(file).startsWith(".env")) updated = rewriteEnv(updated);
    else if (kind === "typescript") updated = rewriteTs(updated, adminOnly);
    else if (kind === "python") updated = rewritePython(updated, adminOnly);
    else if (kind === "rust") updated = rewriteRust(updated, adminOnly, shared, warnings, relPath);
    const changed = updated !== original;
    if (changed) {
      const diff = unifiedDiff(relPath, original, updated);
      diffs.push(diff);
      if (write) writeFileSync(file, updated);
      results.push({
        path: relPath,
        language: kind,
        changed: true,
        status: write ? "written" : "changed",
        diff,
      });
    } else {
      results.push({ path: relPath, language: kind, changed: false, status: "unchanged" });
    }
  }
  const changedFiles = results.filter((item) => item.changed).length;
  const report: MigrateCodemodReport = {
    schema: MIGRATE_CODEMOD_SCHEMA,
    routing_schema: table.schema,
    spec_fingerprint: table.spec_fingerprint,
    path: resolve(options.path),
    ok: true,
    dry_run: !write,
    written: write,
    summary: {
      files_scanned: results.length,
      files_changed: changedFiles,
      files_written: write ? changedFiles : 0,
    },
    files: results,
    diff: diffs.join(""),
    warnings,
  };
  if (!options.json) report.text = renderCodemodReport(report);
  return report;
}

export function renderCodemodReport(report: MigrateCodemodReport): string {
  const lines = [
    `Migration codemod: ${report.path}`,
    `Mode: ${report.dry_run ? "dry-run (no files changed; pass --write to apply)" : "write"}`,
    `Files scanned: ${report.summary.files_scanned}; changed: ${report.summary.files_changed}; written: ${report.summary.files_written}`,
  ];
  for (const file of report.files) {
    if (file.changed) lines.push(`${file.status === "written" ? "WRITTEN" : "CHANGED"} ${file.path}`);
  }
  for (const warning of report.warnings) lines.push(`WARNING ${warning}`);
  if (report.diff) lines.push("", report.diff.trimEnd());
  else lines.push("No changes needed.");
  return lines.join("\n");
}

const PAIR_SOURCE = new Account(
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  "0"
);

async function simulateAddress(
  server: rpc.Server,
  contractId: string,
  method: string,
  passphrase: string
): Promise<string> {
  const transaction = new TransactionBuilder(PAIR_SOURCE, {
    fee: "100",
    networkPassphrase: passphrase,
  })
    .addOperation(new Contract(contractId).call(method))
    .setTimeout(30)
    .build();
  let simulation: Awaited<ReturnType<rpc.Server["simulateTransaction"]>>;
  try {
    simulation = await server.simulateTransaction(transaction);
  } catch (error) {
    throw new MigrateError(`simulation of ${method} failed: ${(error as Error).message}`, "rpc");
  }
  if (rpc.Api.isSimulationError(simulation)) {
    throw new MigrateError(`simulation of ${method} failed: ${simulation.error}`, "rpc");
  }
  if (!simulation.result?.retval) {
    throw new MigrateError(`simulation of ${method} returned no value`, "rpc");
  }
  const value = scValToNative(simulation.result.retval) as unknown;
  if (typeof value !== "string") {
    throw new MigrateError(`simulation of ${method} did not return an address`, "rpc");
  }
  return value;
}

function requireContractId(value: string, label: string): string {
  if (!StrKey.isValidContract(value)) {
    throw new MigrateError(`invalid ${label} contract id: ${value}`, "usage");
  }
  return value;
}

export async function runMigratePair(options: {
  coreId: string;
  adminId: string;
  rpcUrl: string;
  passphrase: string;
  governor?: string;
  network: string;
  routing?: string;
  json?: boolean;
}): Promise<MigratePairReport> {
  const table = loadRoutingTable(options.routing);
  const coreId = requireContractId(options.coreId, "core");
  const adminId = requireContractId(options.adminId, "admin");
  if (options.governor !== undefined && options.governor.trim().length === 0) {
    throw new MigrateError("--governor cannot be empty", "usage");
  }
  let server: rpc.Server;
  try {
    server = new rpc.Server(options.rpcUrl, { allowHttp: options.rpcUrl.startsWith("http://") });
  } catch (error) {
    throw new MigrateError(`cannot create RPC client: ${(error as Error).message}`, "usage");
  }
  const adminCoreView = await simulateAddress(server, adminId, "core_contract", options.passphrase);
  const adminGovernor = await simulateAddress(server, adminId, "governor", options.passphrase);
  const checks: PairCheck[] = [
    {
      name: "admin.core_contract() == --core-id",
      ok: adminCoreView === coreId,
      actual: adminCoreView,
      expected: coreId,
    },
  ];
  if (options.governor !== undefined) {
    checks.push({
      name: "admin.governor() == --governor",
      ok: adminGovernor === options.governor,
      actual: adminGovernor,
      expected: options.governor,
    });
  }
  const paired = checks.every((check) => check.ok);
  const report: MigratePairReport = {
    schema: MIGRATE_PAIR_SCHEMA,
    routing_schema: table.schema,
    spec_fingerprint: table.spec_fingerprint,
    network: options.network,
    rpc_url: options.rpcUrl,
    core_id: coreId,
    admin_id: adminId,
    paired,
    admin_core_contract: adminCoreView,
    admin_governor: adminGovernor,
    checks,
  };
  if (!options.json) report.text = renderPairReport(report);
  return report;
}

export function renderPairReport(report: MigratePairReport): string {
  const lines = [
    `Pairing check (${report.network}): core ${report.core_id} <-> admin ${report.admin_id}`,
    `Routing table: ${report.routing_schema} (spec sha256 ${report.spec_fingerprint})`,
  ];
  for (const check of report.checks) {
    lines.push(`${check.ok ? "OK" : "MISMATCH"} ${check.name}`);
    lines.push(`  actual:   ${check.actual}`);
    if (check.expected !== null && !check.ok) lines.push(`  expected: ${check.expected}`);
  }
  lines.push(`admin.governor(): ${report.admin_governor}`);
  lines.push(report.paired ? "Result: PAIRED" : "Result: MISMATCH (do not send traffic)");
  return lines.join("\n");
}

