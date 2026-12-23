/**
 * Copyable client snippets for the playground (#822): TypeScript, Python,
 * Rust, and curl for the current method, contract ids, and arguments.
 */
import {
  getEnumSpec,
  getStructSpec,
  getUnionSpec,
  isOptionType,
  isResultType,
  isVecType,
  type TypeRef,
} from "../tx-builder/spec.ts";
import type { TxValue } from "../tx-builder/values.ts";
import type { PlaygroundMethod } from "./catalog.ts";
import { Networks } from "@stellar/stellar-sdk";
import { STANDALONE_PASSPHRASE } from "./funding.ts";

export type SnippetLanguage = "typescript" | "python" | "rust" | "curl";
export const SNIPPET_LANGUAGES: readonly SnippetLanguage[] = [
  "typescript",
  "python",
  "rust",
  "curl",
];

export interface SnippetContext {
  method: PlaygroundMethod;
  args: Record<string, TxValue>;
  coreContractId: string;
  adminContractId?: string;
  rpcUrl: string;
  source?: string;
  unsignedXdr?: string;
}

function camelCase(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
}

function contractIdFor(context: SnippetContext): string {
  return context.method.contract === "admin"
    ? context.adminContractId || "<ADMIN_CONTRACT_ID>"
    : context.coreContractId || "<CORE_CONTRACT_ID>";
}

function tsValue(type: TypeRef, value: TxValue | undefined): string {
  if (typeof type === "string") {
    switch (type) {
      case "address":
      case "string":
      case "symbol":
        return JSON.stringify(typeof value === "string" ? value : "");
      case "bool":
        return value === true ? "true" : "false";
      case "u32":
        return String(Number(typeof value === "string" ? value : 0) || 0);
      case "u64":
      case "i128": {
        const text = typeof value === "string" ? value.trim() : "0";
        return `${/^-?\d+$/.test(text) ? text : "0"}n`;
      }
      case "bytes32":
      case "bytes64": {
        const hex = typeof value === "string" ? value : "";
        return `Uint8Array.from(Buffer.from(${JSON.stringify(hex)}, "hex"))`;
      }
      default: {
        const struct = getStructSpec(type);
        if (struct) {
          const object =
            value && typeof value === "object" && !Array.isArray(value)
              ? (value as Record<string, TxValue>)
              : {};
          const fields = struct.fields.map(
            (field) => `${camelCase(field.name)}: ${tsValue(field.type, object[field.name])}`,
          );
          return `{ ${fields.join(", ")} }`;
        }
        const enumSpec = getEnumSpec(type);
        if (enumSpec) {
          return JSON.stringify(typeof value === "string" ? value : enumSpec.cases[0]?.name ?? "");
        }
        const union = getUnionSpec(type);
        if (union) {
          const variant =
            value && typeof value === "object" && "variant" in value
              ? String((value as { variant: unknown }).variant)
              : union.cases[0]?.name ?? "";
          return JSON.stringify(variant);
        }
        return "undefined";
      }
    }
  }
  if (isVecType(type)) {
    const entries = Array.isArray(value) ? value : [];
    return `[${entries.map((entry) => tsValue(type.vec, entry)).join(", ")}]`;
  }
  if (isOptionType(type)) {
    return value === null || value === undefined ? "null" : tsValue(type.option, value);
  }
  if (isResultType(type)) {
    const inner =
      value && typeof value === "object" && "values" in value && Array.isArray((value as { values: unknown[] }).values)
        ? ((value as { values: TxValue[] }).values[0] ?? null)
        : null;
    return `{ ok: ${tsValue(type.result.ok, inner)} }`;
  }
  return "undefined";
}

function tsArgsObject(context: SnippetContext): string {
  const entries = context.method.args.map(
    (arg) => `  ${camelCase(arg.name)}: ${tsValue(arg.type, context.args[arg.name])},`,
  );
  return entries.length === 0 ? "{}" : `{\n${entries.join("\n")}\n}`;
}

function pyValue(type: TypeRef, value: TxValue | undefined): string {
  if (typeof type === "string") {
    switch (type) {
      case "address":
      case "string":
      case "symbol":
      case "bytes32":
      case "bytes64":
        return JSON.stringify(typeof value === "string" ? value : "");
      case "bool":
        return value === true ? "True" : "False";
      case "u32":
      case "u64":
      case "i128": {
        const text = typeof value === "string" ? value.trim() : "0";
        return /^-?\d+$/.test(text) ? text : "0";
      }
      default: {
        const struct = getStructSpec(type);
        if (struct) {
          const object =
            value && typeof value === "object" && !Array.isArray(value)
              ? (value as Record<string, TxValue>)
              : {};
          const fields = struct.fields.map(
            (field) => `${JSON.stringify(field.name)}: ${pyValue(field.type, object[field.name])}`,
          );
          return `{${fields.join(", ")}}`;
        }
        const enumSpec = getEnumSpec(type);
        if (enumSpec) {
          return JSON.stringify(typeof value === "string" ? value : enumSpec.cases[0]?.name ?? "");
        }
        return JSON.stringify(typeof value === "string" ? value : "");
      }
    }
  }
  if (isVecType(type)) {
    const entries = Array.isArray(value) ? value : [];
    return `[${entries.map((entry) => pyValue(type.vec, entry)).join(", ")}]`;
  }
  if (isOptionType(type)) {
    return value === null || value === undefined ? "None" : pyValue(type.option, value);
  }
  if (isResultType(type)) {
    return pyValue(type.result.ok, null);
  }
  return "None";
}

const PYTHON_WRITE_METHODS = new Set(["create_stream", "withdraw", "withdraw_max", "cancel_stream", "top_up"]);

function pythonSnippet(context: SnippetContext): string {
  const method = context.method;
  const callTarget =
    method.contract === "admin" ? `client.admin.${method.name}` : `client.${method.name}`;
  const callArgs = method.args
    .map((arg) => pyValue(arg.type, context.args[arg.name]))
    .join(", ");
  const lines = [
    "from streampay import Client",
    "",
    "client = Client(",
    `    contract_id=${JSON.stringify(context.coreContractId || "<CORE_CONTRACT_ID>")},`,
    `    admin_contract_id=${JSON.stringify(context.adminContractId || "<ADMIN_CONTRACT_ID>")},`,
    `    rpc_url=${JSON.stringify(context.rpcUrl)},`,
    "    network_passphrase=\"Test SDF Network ; September 2015\",",
    ")",
    "",
  ];
  if (method.mutating && method.contract === "admin") {
    lines.push(
      `# Admin write method: ${method.name} (${method.args.map((arg) => arg.name).join(", ")})`,
      "# The Python SDK admin surface is read-only. Use the TypeScript SDK, Rust SDK, or CLI for admin writes.",
    );
  } else if (method.mutating && !PYTHON_WRITE_METHODS.has(method.name)) {
    lines.push(
      `# Write method: ${method.name} on the core contract (${method.args.map((arg) => arg.name).join(", ")})`,
      "# Encode the args with the generated helpers and submit with a signer.",
    );
  } else {
    lines.push(`result = ${callTarget}(${callArgs})`, "print(result)");
  }
  return lines.join("\n") + "\n";
}

function rustValue(type: TypeRef, value: TxValue | undefined): string {
  if (typeof type === "string") {
    switch (type) {
      case "address":
      case "string":
      case "symbol":
      case "bytes32":
      case "bytes64":
        return JSON.stringify(typeof value === "string" ? value : "");
      case "bool":
        return value === true ? "true" : "false";
      case "u32":
      case "u64":
      case "i128": {
        const text = typeof value === "string" ? value.trim() : "0";
        return /^-?\d+$/.test(text) ? text : "0";
      }
      default:
        return "todo!()";
    }
  }
  if (isOptionType(type)) {
    return value === null || value === undefined ? "None" : `Some(${rustValue(type.option, value)})`;
  }
  return "todo!()";
}

function rustSnippet(context: SnippetContext): string {
  const method = context.method;
  const clientType = method.contract === "admin" ? "AdminReadClient" : "ReadClient";
  const contractId = contractIdFor(context);
  const args = method.args.map((arg) => rustValue(arg.type, context.args[arg.name])).join(", ");
  if (method.mutating) {
    return [
      `// ${method.contract} write method: ${method.name} on contract ${contractId}`,
      `// Generated helpers: ${method.name}_args(...) encode the arguments;`,
      "// then simulate, sign with your wallet/submitter, and submit to Testnet.",
      `// rpc: ${context.rpcUrl}`,
      "",
    ].join("\n");
  }
  return [
    "use streampay_sdk::{AdminReadClient, ReadClient, ReadTransport};",
    "use stellar_xdr::ScVal;",
    "",
    "struct Rpc;",
    "impl ReadTransport for Rpc {",
    "    type Error = std::io::Error;",
    "    fn simulate(&self, method: &str, args: Vec<ScVal>) -> Result<ScVal, Self::Error> {",
    `        // RPC: ${context.rpcUrl} (${method.contract} contract ${contractId})`,
    "        let _ = (method, args);",
    '        Err(std::io::Error::other("connect your Testnet RPC transport"))',
    "    }",
    "}",
    "",
    `let client = ${clientType}::new(Rpc); // ${method.contract} contract: ${contractId}`,
    `let result = client.${method.name}(${args})?;`,
    "println!(\"{result:?}\");",
    "",
  ].join("\n");
}

function shellSingleQuote(text: string): string {
  return text.replace(/'/g, "'\\''");
}

function curlSnippet(context: SnippetContext): string {
  const method = context.method;
  const contractId = contractIdFor(context);
  const xdr = context.unsignedXdr || "<unsigned transaction XDR>";
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "simulateTransaction",
    params: { transaction: xdr },
  });
  const lines = [
    `# StreamPay playground: ${method.contract} ${method.name} on ${contractId}`,
    ...(context.source ? [`# source: ${context.source}`] : []),
    `curl -sS -X POST ${JSON.stringify(context.rpcUrl)} \\`,
    "  -H 'Content-Type: application/json' \\",
    `  -d '${shellSingleQuote(body)}'`,
  ];
  if (method.mutating) {
    lines.push(
      "# For a write: assemble, sign, and submit the transaction with your wallet or the SDK.",
    );
  }
  return lines.join("\n") + "\n";
}

export function generateSnippet(language: SnippetLanguage, context: SnippetContext): string {
  switch (language) {
    case "typescript": {
      const method = context.method;
      const clientCall =
        method.contract === "admin"
          ? `client.admin.${camelCase(method.name)}(${tsArgsObject(context)})`
          : `client.${camelCase(method.name)}(${tsArgsObject(context)})`;
      return [
        `// StreamPay playground: ${method.contract} ${method.name}`,
        'import { StreamPayClient, signerFromKeypair } from "@streampay/sdk";',
        'import { Keypair } from "@stellar/stellar-sdk";',
        "",
        "const client = new StreamPayClient({",
        `  contractId: ${JSON.stringify(context.coreContractId || "<CORE_CONTRACT_ID>")},`,
        `  adminContractId: ${JSON.stringify(context.adminContractId || "<ADMIN_CONTRACT_ID>")},`,
        `  rpcUrl: ${JSON.stringify(context.rpcUrl)},`,
        `  networkPassphrase: ${JSON.stringify(Networks.TESTNET)},`,
        "  // Writes need a signer; reads can omit this line.",
        "  signer: signerFromKeypair(Keypair.fromSecret(process.env.STREAMPAY_SECRET_KEY!)),",
        "});",
        "",
        `const result = await ${clientCall};`,
        "console.log(result);",
        "",
      ].join("\n");
    }
    case "python":
      return pythonSnippet(context);
    case "rust":
      return rustSnippet(context);
    case "curl":
      return curlSnippet(context);
  }
}

export function generateSnippets(context: SnippetContext): Record<SnippetLanguage, string> {
  return {
    typescript: generateSnippet("typescript", context),
    python: generateSnippet("python", context),
    rust: generateSnippet("rust", context),
    curl: generateSnippet("curl", context),
  };
}

export { STANDALONE_PASSPHRASE };
