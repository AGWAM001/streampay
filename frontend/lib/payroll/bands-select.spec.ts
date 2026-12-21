import { describe, expect, it } from "vitest";
import { selectMatchingBand } from "../stream-validation";
import type { SalaryBand } from "./bands";

describe("selectMatchingBand decimal comparison", () => {
  it("compares decimal min/max values at the same scale (2 > 1.5)", () => {
    const bands: SalaryBand[] = [
      { id: "b1", role: "eng", asset: "USDC", min: "1.5", max: "5", period: "monthly", createdAt: 1 },
      { id: "b2", role: "eng", asset: "USDC", min: "2", max: "4", period: "monthly", createdAt: 1 },
    ];
    const selected = selectMatchingBand(bands, "USDC", "eng");
    expect(selected?.id).toBe("b2");
  });
});
