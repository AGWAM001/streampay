/**
 * Typed argument validation for the playground (#822).
 *
 * Every argument is encoded with the same spec-driven ScVal codec as the
 * transaction builder, so validation errors match what simulation would hit.
 */
import { StrKey } from "@stellar/stellar-sdk";
import {
  type ContractSpec,
  type SpecFunction,
} from "../tx-builder/spec.ts";
import { toScVal, type TxValue } from "../tx-builder/values.ts";

export const PLAYGROUND_SAMPLE_SOURCE =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export interface PlaygroundValidationIssue {
  field: string;
  message: string;
}

export interface PlaygroundValidationResult {
  ok: boolean;
  issues: PlaygroundValidationIssue[];
}

export function validatePlaygroundCall(input: {
  spec: ContractSpec;
  method: SpecFunction;
  values: Record<string, TxValue>;
  contractId: string;
  source?: string;
  requireSource?: boolean;
}): PlaygroundValidationResult {
  const issues: PlaygroundValidationIssue[] = [];
  const contractId = input.contractId.trim();
  if (!contractId) {
    issues.push({ field: "contractId", message: "Contract ID is required." });
  } else if (!StrKey.isValidContract(contractId)) {
    issues.push({
      field: "contractId",
      message: "Contract ID must be a valid C... Stellar contract address.",
    });
  }
  const source = (input.source ?? "").trim();
  if (input.requireSource && !source) {
    issues.push({ field: "source", message: "A funded source account is required to submit." });
  } else if (source && !StrKey.isValidEd25519PublicKey(source)) {
    issues.push({ field: "source", message: "Source account must be a valid G... Stellar account." });
  }
  for (const arg of input.method.args) {
    try {
      toScVal(input.spec, arg.type, input.values[arg.name], `${input.method.name}.${arg.name}`);
    } catch (error) {
      issues.push({
        field: arg.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { ok: issues.length === 0, issues };
}

export function formatValidationIssues(issues: PlaygroundValidationIssue[]): string {
  return issues.map((issue) => issue.message).join(" ");
}
