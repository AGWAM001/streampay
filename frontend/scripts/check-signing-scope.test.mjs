import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { CASES, runCase } from "./signing-scope-fixtures.mjs";
import { loadAllowlist, scanSigningScope } from "./check-signing-scope.mjs";

describe("signing-scope gate fixtures", () => {
  for (const testCase of CASES) {
    it(testCase.name, () => {
      const found = runCase(testCase).join("\n");
      if (testCase.expect.length === 0) {
        assert.equal(found, "");
        return;
      }
      assert.notEqual(found, "", "expected a violation");
      for (const needle of testCase.expect)
        assert.ok(
          found.includes(needle),
          `missing ${JSON.stringify(needle)} in:\n${found}`,
        );
    });
  }
});

describe("signing-scope gate on the real tree", () => {
  it("every signing call site in app, components and lib is scoped or allowlisted", () => {
    assert.deepEqual(scanSigningScope(), []);
  });

  it("every allowlist entry states a reason", () => {
    assert.deepEqual(loadAllowlist().problems, []);
    assert.ok(
      loadAllowlist().entries.every((entry) => entry.reason.length > 20),
    );
  });

  it("a stale allowlist entry is reported", () => {
    const violations = scanSigningScope(undefined, {
      entries: [
        {
          file: "lib/format.ts",
          match: "no-such-signing-call(",
          reason: "stale on purpose, for the test",
        },
      ],
      problems: [],
    });
    assert.ok(violations.some((v) => v.includes("stale entry")));
  });
});
