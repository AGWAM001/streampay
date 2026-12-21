import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface ClaimThresholdRule {
  id: string;
  address: string;
  asset: string;
  threshold: string;
  lastBalance: string | null;
  armed: boolean;
  crossings: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreateClaimThresholdInput {
  address: string;
  asset: string;
  threshold: string;
}

export interface ClaimThresholdObservation {
  rule: ClaimThresholdRule;
  crossed: boolean;
}

const I128_MAX = (1n << 127n) - 1n;
const DEFAULT_STATE_PATH =
  process.env.STREAMPAY_NOTIFICATION_RULES_PATH ??
  join(process.cwd(), ".streampay", "claim-threshold-rules.json");

function copyRule(rule: ClaimThresholdRule): ClaimThresholdRule {
  return { ...rule };
}

function isRule(value: unknown): value is ClaimThresholdRule {
  if (!value || typeof value !== "object") return false;
  const rule = value as Record<string, unknown>;
  return (
    typeof rule.id === "string" &&
    typeof rule.address === "string" &&
    typeof rule.asset === "string" &&
    typeof rule.threshold === "string" &&
    (rule.lastBalance === null || typeof rule.lastBalance === "string") &&
    typeof rule.armed === "boolean" &&
    Number.isSafeInteger(rule.crossings) &&
    typeof rule.createdAt === "number" &&
    typeof rule.updatedAt === "number"
  );
}

export class ClaimThresholdStore {
  private readonly filePath: string;
  private readonly rules = new Map<string, ClaimThresholdRule>();

  constructor(filePath = DEFAULT_STATE_PATH) {
    this.filePath = filePath;
    if (!existsSync(this.filePath)) return;

    const parsed: unknown = JSON.parse(readFileSync(this.filePath, "utf8"));
    if (!Array.isArray(parsed) || !parsed.every(isRule)) {
      throw new Error(`Invalid claim threshold state file: ${this.filePath}`);
    }
    for (const rule of parsed) this.rules.set(rule.id, copyRule(rule));
  }

  list(address?: string): ClaimThresholdRule[] {
    return [...this.rules.values()]
      .filter((rule) => address === undefined || rule.address === address)
      .map(copyRule);
  }

  add(input: CreateClaimThresholdInput, nowMs = Date.now()): ClaimThresholdRule {
    if (!/^[1-9]\d*$/.test(input.threshold)) {
      throw new RangeError("threshold must be a positive integer in stroops");
    }
    const threshold = BigInt(input.threshold);
    if (threshold > I128_MAX) {
      throw new RangeError("threshold exceeds the maximum supported stroop amount");
    }
    if ([...this.rules.values()].some((rule) => rule.address === input.address && rule.asset === input.asset)) {
      throw new Error("A threshold rule already exists for this asset");
    }

    const now = Math.floor(nowMs / 1000);
    const rule: ClaimThresholdRule = {
      id: `threshold_${randomBytes(12).toString("hex")}`,
      address: input.address,
      asset: input.asset,
      threshold: threshold.toString(),
      lastBalance: null,
      armed: true,
      crossings: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.rules.set(rule.id, rule);
    this.persist();
    return copyRule(rule);
  }

  remove(id: string, address: string): boolean {
    const rule = this.rules.get(id);
    if (!rule || rule.address !== address) return false;
    this.rules.delete(id);
    this.persist();
    return true;
  }

  shouldAlert(id: string, balance: bigint): boolean {
    if (balance < 0n) throw new RangeError("claimable balance cannot be negative");
    const rule = this.rules.get(id);
    if (!rule) throw new Error(`Claim threshold rule not found: ${id}`);

    const threshold = BigInt(rule.threshold);
    const previous = rule.lastBalance === null ? null : BigInt(rule.lastBalance);
    return (
      rule.armed &&
      (previous === null ? balance >= threshold : previous < threshold && balance >= threshold)
    );
  }

  observe(id: string, balance: bigint, nowMs = Date.now()): ClaimThresholdObservation {
    if (balance < 0n) throw new RangeError("claimable balance cannot be negative");
    const rule = this.rules.get(id);
    if (!rule) throw new Error(`Claim threshold rule not found: ${id}`);

    const threshold = BigInt(rule.threshold);
    const crossed = this.shouldAlert(id, balance);

    if (crossed) {
      rule.armed = false;
      rule.crossings++;
    } else if (balance < threshold) {
      rule.armed = true;
    }
    rule.lastBalance = balance.toString();
    rule.updatedAt = Math.floor(nowMs / 1000);
    this.persist();
    return { rule: copyRule(rule), crossed };
  }

  clear(): void {
    this.rules.clear();
    this.persist();
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temporaryPath, JSON.stringify([...this.rules.values()]), { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, this.filePath);
  }
}

export const defaultClaimThresholdStore = new ClaimThresholdStore();
