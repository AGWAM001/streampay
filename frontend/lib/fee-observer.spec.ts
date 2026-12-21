import { describe, expect, it } from "vitest";
import { isLocalHttpUrl } from "./fee-observer";

describe("isLocalHttpUrl", () => {
  it("allows http only on local development hosts", () => {
    expect(isLocalHttpUrl("http://localhost:8000")).toBe(true);
    expect(isLocalHttpUrl("http://127.0.0.1:8000")).toBe(true);
    expect(isLocalHttpUrl("http://[::1]:8000")).toBe(true);
    expect(isLocalHttpUrl("http://rpc.local:8000")).toBe(true);
  });

  it("rejects remote http, https, and invalid URLs", () => {
    expect(isLocalHttpUrl("http://soroban-testnet.stellar.org")).toBe(false);
    expect(isLocalHttpUrl("http://example.com")).toBe(false);
    expect(isLocalHttpUrl("https://localhost:8000")).toBe(false);
    expect(isLocalHttpUrl("not a url")).toBe(false);
  });
});
