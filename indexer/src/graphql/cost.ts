/**
 * Weighted GraphQL query cost estimation (#878).
 *
 * The static complexity score (#576) bounds query shape; this estimator makes
 * the actual work visible and charges it against per-tenant budgets. The cost
 * is computed from the parsed AST + variables before any store call:
 *
 * - scalar leaf field: 1
 * - object / relation field: 2, plus its children
 * - list/relation fan-out field (`streams`, `events`, `streamHistory`,
 *   `streamEvents`, `streamsByRecipient`, `streamsByAddress`,
 *   `webhookSubscriptions`): 5, plus `children × first`; omitted `first`
 *   is charged at the schema maximum to match resolver defaults safely.
 *
 * `first` is resolved from variables, clamped to the schema maximum (100), so
 * `first: 10000` costs the same as `first: 100` — no variable bypass. Aliases
 * are separate AST selections and each one is charged. The traversal has hard
 * node and depth bounds so a pathological AST cannot blow up the estimator.
 */
import { resolveArgs, type FieldNode } from "./parser.js";

export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = MAX_PAGE_SIZE;
export const MAX_COST_NODES = 10_000;
export const MAX_COST_DEPTH = 32;

export const SCALAR_COST = 1;
export const OBJECT_COST = 2;
export const RELATION_COST = 5;

const LIST_FIELDS = new Set([
  "streams",
  "events",
  "streamHistory",
  "streamEvents",
  "streamsByRecipient",
  "streamsByAddress",
  "webhookSubscriptions",
]);

/** Connection wrapper lists already paid for by the parent fan-out. */
const STRUCTURAL_LIST_FIELDS = new Set(["edges", "nodes"]);

export interface CostOptions {
  maxPageSize?: number;
  defaultPageSize?: number;
  maxNodes?: number;
  maxDepth?: number;
}

export interface CostEstimate {
  cost: number;
  nodes: number;
}

export class CostEstimationError extends Error {
  readonly code = "QUERY_COST_UNBOUNDED";
  constructor(message: string) {
    super(message);
    this.name = "CostEstimationError";
  }
}

function clampPageSize(raw: unknown, maxPageSize: number, defaultPageSize: number): number {
  if (raw === undefined || raw === null || raw === "") return defaultPageSize;
  const n = Number(raw);
  if (!Number.isFinite(n)) return maxPageSize;
  const truncated = Math.trunc(n);
  if (truncated < 1) return 1;
  return Math.min(truncated, maxPageSize);
}

function walk(
  fields: FieldNode[],
  variables: Record<string, unknown>,
  opts: Required<CostOptions>,
  depth: number,
  counter: { nodes: number }
): number {
  if (depth > opts.maxDepth) {
    throw new CostEstimationError(`query nesting exceeds cost-estimator bound ${opts.maxDepth}`);
  }
  let total = 0;
  for (const field of fields) {
    counter.nodes++;
    if (counter.nodes > opts.maxNodes) {
      throw new CostEstimationError(`query exceeds cost-estimator bound of ${opts.maxNodes} selections`);
    }
    if (!field.selections || field.selections.length === 0) {
      total += SCALAR_COST;
      continue;
    }

    const args = resolveArgs(field.args, variables);
    const isStructuralList = STRUCTURAL_LIST_FIELDS.has(field.name);
    const isList = isStructuralList || LIST_FIELDS.has(field.name);
    const base = isList ? RELATION_COST : OBJECT_COST;
    const childCost = walk(field.selections, variables, opts, depth + 1, counter);

    let fanout = 1;
    if (isList && !isStructuralList) {
      fanout = clampPageSize(args.first, opts.maxPageSize, opts.defaultPageSize);
    }
    total += base + childCost * fanout;
  }
  return total;
}

/** Estimate weighted cost for a parsed selection set with the given variables. */
export function estimateQueryCost(
  selections: FieldNode[],
  variables: Record<string, unknown> = {},
  options: CostOptions = {}
): CostEstimate {
  const opts: Required<CostOptions> = {
    maxPageSize: options.maxPageSize ?? MAX_PAGE_SIZE,
    defaultPageSize: options.defaultPageSize ?? DEFAULT_PAGE_SIZE,
    maxNodes: options.maxNodes ?? MAX_COST_NODES,
    maxDepth: options.maxDepth ?? MAX_COST_DEPTH,
  };
  const counter = { nodes: 0 };
  const cost = walk(selections, variables, opts, 1, counter);
  return { cost, nodes: counter.nodes };
}

/** Convenience wrapper returning just the weighted cost. */
export function queryCost(
  selections: FieldNode[],
  variables: Record<string, unknown> = {},
  options: CostOptions = {}
): number {
  return estimateQueryCost(selections, variables, options).cost;
}
