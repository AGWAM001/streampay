/**
 * Method catalog for the interactive docs playground (#822).
 *
 * The list comes from the canonical contract spec, split by owning contract.
 * Shared methods (same name on core and admin) appear under both tabs and are
 * marked `shared`.
 */
import {
  CONTRACT_SPEC,
  SPEC_FUNCTIONS,
  getStructSpec,
  type SpecArg,
  type SpecFunction,
  type TypeRef,
} from "../tx-builder/spec.ts";

export const PLAYGROUND_CONTRACTS = ["core", "admin"] as const;
export type PlaygroundContract = (typeof PLAYGROUND_CONTRACTS)[number];

export interface PlaygroundMethod {
  id: string;
  contract: PlaygroundContract;
  name: string;
  doc: string;
  args: SpecArg[];
  returns?: TypeRef;
  mutating: boolean;
  shared: boolean;
}

function contractOf(fn: SpecFunction): PlaygroundContract {
  return fn.contract === "admin" ? "admin" : "core";
}

const NAME_COUNTS = new Map<string, number>();
for (const fn of SPEC_FUNCTIONS) {
  NAME_COUNTS.set(fn.name, (NAME_COUNTS.get(fn.name) ?? 0) + 1);
}

export const PLAYGROUND_METHODS: readonly PlaygroundMethod[] = SPEC_FUNCTIONS.map((fn) => {
  const contract = contractOf(fn);
  return {
    id: `${contract}:${fn.name}`,
    contract,
    name: fn.name,
    doc: fn.doc ?? "",
    args: fn.args,
    returns: fn.returns,
    mutating: Boolean(fn.mutating),
    shared: (NAME_COUNTS.get(fn.name) ?? 0) > 1,
  };
});

export function findPlaygroundMethod(
  contract: PlaygroundContract,
  name: string,
): PlaygroundMethod | undefined {
  return PLAYGROUND_METHODS.find((method) => method.contract === contract && method.name === name);
}

export function listPlaygroundMethods(options: {
  contract: PlaygroundContract;
  query?: string;
  mutatingOnly?: boolean;
}): PlaygroundMethod[] {
  const query = (options.query ?? "").trim().toLowerCase();
  return PLAYGROUND_METHODS.filter((method) => {
    if (method.contract !== options.contract) return false;
    if (options.mutatingOnly && !method.mutating) return false;
    if (!query) return true;
    return (
      method.name.toLowerCase().includes(query) ||
      method.doc.toLowerCase().includes(query)
    );
  });
}

export function countPlaygroundMethods(contract: PlaygroundContract): number {
  return PLAYGROUND_METHODS.filter((method) => method.contract === contract).length;
}

export function defaultArgsForPlaygroundMethod(
  method: PlaygroundMethod,
): Record<string, unknown> {
  return Object.fromEntries(method.args.map((arg) => [arg.name, defaultValue(arg.type)]));
}

function defaultValue(type: TypeRef): unknown {
  if (typeof type === "string") {
    switch (type) {
      case "address":
      case "bytes32":
      case "bytes64":
      case "string":
      case "symbol":
        return "";
      case "bool":
        return false;
      case "u32":
      case "u64":
      case "i128":
        return "0";
      default: {
        const struct = getStructSpec(type);
        if (struct) {
          return Object.fromEntries(
            struct.fields.map((field) => [field.name, defaultValue(field.type)]),
          );
        }
        return "";
      }
    }
  }
  if ("vec" in type) return [];
  if ("option" in type) return null;
  if ("result" in type) return { variant: "Ok", values: [defaultValue(type.result.ok)] };
  return "";
}

export const PLAYGROUND_SPEC_SOURCE = "sdks/spec/streampay.spec.json";
export { CONTRACT_SPEC };
