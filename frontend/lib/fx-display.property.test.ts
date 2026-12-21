/**
 * Property tests for display rounding and precision (issue #868).
 *
 * Wherever the app shows a converted or truncated amount, rounding is display
 * only: it must never make a balance look larger, order amounts wrongly, or
 * change the number a locale's separators stand for. Instead of hand-picked
 * examples these run over a deterministic, seeded set of amounts, precisions
 * and locales, including zero, one smallest unit, 2^53 +/- 1 and i128-scale
 * values. No new dependency: a 32-bit mulberry32 generator with a fixed seed, so
 * a failure always reproduces and the whole file runs in well under a second.
 *
 * "Truncation" here means toward zero. A displayed magnitude is never larger
 * than the real one, and a non-zero amount that would truncate to zero is shown
 * with an explicit `<`/`>` marker, never as a bare `0`.
 */
import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { formatAmount, formatRational } from "./format.ts";
import {
  STROOP_DECIMALS,
  formatStroops,
  formatTokenAmount,
  parseTokenAmount,
} from "./i18n/amounts.ts";
import { SUPPORTED_LOCALES } from "./i18n/locales.ts";

/** Fixed seed: change it only deliberately. */
export const SEED = 0x868;
const I128_MAX = 2n ** 127n - 1n;
const I128_MIN = -(2n ** 127n);

/** The supported locales plus shapes with other separators and digit systems. */
const LOCALES: readonly string[] = [
  ...SUPPORTED_LOCALES,
  "sv", // space grouping, comma decimal
  "fr", // narrow no-break space grouping
  "de-CH", // apostrophe grouping
  "hi-IN", // 3;2;2 grouping
  "ar-u-nu-arab", // Arabic-Indic digits
];
const DECIMALS = [0, 1, 2, 6, 7, 12, 18] as const;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random non-negative bigint of up to `bits` bits. */
function randomBigInt(rng: () => number, bits: number): bigint {
  let out = 0n;
  for (let produced = 0; produced < bits; produced += 32) {
    out = (out << 32n) | BigInt(Math.floor(rng() * 4294967296));
  }
  return out & ((1n << BigInt(bits)) - 1n);
}

/** Zero, one unit, powers of ten +/- 1, 2^53 +/- 1, i128 limits and random values. */
function amounts(count: number, seed = SEED): bigint[] {
  const rng = mulberry32(seed);
  const edge = new Set<bigint>([
    0n,
    1n,
    2n,
    9n,
    10n,
    99n,
    100n,
    101n,
    I128_MAX,
  ]);
  for (let k = 1; k <= 38; k += 1) {
    const p = 10n ** BigInt(k);
    edge
      .add(p - 1n)
      .add(p)
      .add(p + 1n);
  }
  for (const n of [
    2n ** 53n - 1n,
    2n ** 53n,
    2n ** 53n + 1n,
    2n ** 63n,
    2n ** 64n,
    2n ** 100n,
  ]) {
    edge.add(n);
  }
  const out = [...edge];
  while (out.length < count)
    out.push(randomBigInt(rng, 1 + Math.floor(rng() * 127)));
  return out;
}

const POSITIVE = amounts(160);
const SIGNED = [
  ...POSITIVE,
  ...POSITIVE.filter((v) => v > 0n).map((v) => -v),
  I128_MIN,
];

/** Precision pairs: every maxFractionDigits from 0..decimals (kept small by sampling). */
function precisions(): Array<{ decimals: number; max: number }> {
  const out: Array<{ decimals: number; max: number }> = [];
  for (const decimals of DECIMALS) {
    const maxes = new Set([
      0,
      1,
      Math.floor(decimals / 2),
      decimals - 1,
      decimals,
    ]);
    for (const max of maxes)
      if (max >= 0 && max <= decimals) out.push({ decimals, max });
  }
  return out;
}
const PRECISIONS = precisions();

const unitOf = (decimals: number, max: number): bigint =>
  10n ** BigInt(decimals - max);
const abs = (v: bigint): bigint => (v < 0n ? -v : v);

/** True when the display uses the "smaller than the smallest shown digit" marker. */
const isMarker = (text: string): boolean =>
  /^[<>]/.test(text) || /[<>]/.test(text);

/** The numeric value a display stands for, in smallest units; a marker is zero. */
function displayedValue(
  text: string,
  locale: string,
  decimals: number,
): bigint {
  if (isMarker(text)) return 0n;
  const parsed = parseTokenAmount(text, locale, {
    decimals,
    allowNegative: true,
  });
  if (!parsed.ok) {
    assert.fail(
      `"${text}" (${locale}, decimals ${decimals}) did not parse: ${parsed.reason}`,
    );
  }
  return parsed.value;
}

let cases = 0;
const counted = <T>(fn: () => T): T => {
  cases += 1;
  return fn();
};

describe("display rounding properties (seed 0x868)", () => {
  it("formatted-then-parsed never exceeds the original when truncating", () => {
    for (const locale of LOCALES) {
      for (const { decimals, max } of PRECISIONS) {
        for (const v of POSITIVE) {
          counted(() => {
            const text = formatTokenAmount(v, {
              locale,
              decimals,
              maxFractionDigits: max,
            });
            const shown = displayedValue(text, locale, decimals);
            assert.ok(
              shown <= v,
              `${locale} d${decimals} m${max}: ${v} displayed as "${text}" = ${shown}`,
            );
          });
        }
      }
    }
  });

  it("a negative amount's displayed magnitude never exceeds the real one", () => {
    for (const locale of LOCALES) {
      for (const { decimals, max } of PRECISIONS) {
        for (const v of SIGNED.filter((x) => x < 0n)) {
          counted(() => {
            const text = formatTokenAmount(v, {
              locale,
              decimals,
              maxFractionDigits: max,
            });
            const shown = displayedValue(text, locale, decimals);
            assert.ok(
              abs(shown) <= abs(v),
              `${locale} d${decimals} m${max}: ${v} displayed as "${text}"`,
            );
            assert.ok(
              shown <= 0n,
              `a negative amount must not display as positive: "${text}"`,
            );
          });
        }
      }
    }
  });

  it("truncation error is strictly less than one unit of the last displayed digit", () => {
    for (const locale of ["en", "de", "hi-IN", "ar-u-nu-arab"]) {
      for (const { decimals, max } of PRECISIONS) {
        const unit = unitOf(decimals, max);
        for (const v of SIGNED) {
          counted(() => {
            const text = formatTokenAmount(v, {
              locale,
              decimals,
              maxFractionDigits: max,
            });
            const error = abs(v) - abs(displayedValue(text, locale, decimals));
            assert.ok(
              error >= 0n && error < unit,
              `${locale} d${decimals} m${max}: ${v} -> "${text}" error ${error} >= unit ${unit}`,
            );
          });
        }
      }
    }
  });

  it("matches an independent BigInt reference for truncation", () => {
    for (const { decimals, max } of PRECISIONS) {
      const unit = unitOf(decimals, max);
      for (const v of POSITIVE) {
        counted(() => {
          const expected = (v / unit) * unit; // floor to the last displayed digit
          const text = formatTokenAmount(v, {
            locale: "en",
            decimals,
            maxFractionDigits: max,
            useGrouping: false,
          });
          if (isMarker(text)) {
            assert.equal(expected, 0n);
            return;
          }
          assert.equal(
            displayedValue(text, "en", decimals),
            expected,
            `${v} d${decimals} m${max} -> "${text}"`,
          );
        });
      }
    }
  });

  it("full precision (no truncation) round-trips exactly, including negatives", () => {
    for (const locale of LOCALES) {
      for (const decimals of DECIMALS) {
        for (const v of SIGNED) {
          counted(() => {
            const text = formatTokenAmount(v, { locale, decimals });
            assert.equal(
              displayedValue(text, locale, decimals),
              v,
              `${locale} d${decimals}: "${text}"`,
            );
          });
        }
      }
    }
  });
});

describe("monotonic display", () => {
  it("a larger input never displays smaller at the same precision", () => {
    const sorted = [...SIGNED].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const locale of ["en", "de", "sv", "hi-IN", "ar-u-nu-arab"]) {
      for (const { decimals, max } of PRECISIONS) {
        let previous: bigint | null = null;
        for (const v of sorted) {
          counted(() => {
            const shown = displayedValue(
              formatTokenAmount(v, {
                locale,
                decimals,
                maxFractionDigits: max,
              }),
              locale,
              decimals,
            );
            if (previous !== null)
              assert.ok(
                shown >= previous,
                `${locale} d${decimals} m${max}: ${v} displays below its predecessor`,
              );
            previous = shown;
          });
        }
      }
    }
  });

  it("a rate display is monotonic in the numerator and never overstates", () => {
    const rng = mulberry32(SEED + 1);
    for (let i = 0; i < 400; i += 1) {
      const denominator = 1n + randomBigInt(rng, 1 + Math.floor(rng() * 64));
      const a = randomBigInt(rng, 80);
      const b = a + randomBigInt(rng, 60);
      for (const max of [0, 2, 6]) {
        counted(() => {
          const low = rationalValue(formatRational(a, denominator, max), max);
          const high = rationalValue(formatRational(b, denominator, max), max);
          assert.ok(
            low <= high,
            `${a}/${denominator} vs ${b}/${denominator} at ${max}`,
          );
          // Never above the true value: low/10^max <= a/denominator.
          assert.ok(
            low * denominator <= a * 10n ** BigInt(max),
            `${a}/${denominator} overstated at ${max}`,
          );
        });
      }
    }
  });
});

/** The value of a formatRational string as an integer scaled by 10^max. */
function rationalValue(text: string, max: number): bigint {
  const body = text.replace(/^≈/, "");
  const [whole, fraction = ""] = body.split(".");
  return BigInt(whole) * 10n ** BigInt(max) + BigInt(fraction.padEnd(max, "0"));
}

describe("rounding that would hide a non-zero amount", () => {
  it("never shows a non-zero amount as a bare zero", () => {
    for (const locale of LOCALES) {
      for (const { decimals, max } of PRECISIONS) {
        const unit = unitOf(decimals, max);
        for (const v of [1n, unit - 1n, 7n].filter((x) => x > 0n && x < unit)) {
          for (const signed of [v, -v]) {
            counted(() => {
              const text = formatTokenAmount(signed, {
                locale,
                decimals,
                maxFractionDigits: max,
              });
              assert.ok(
                isMarker(text),
                `${locale} d${decimals} m${max}: ${signed} displays as "${text}", an unmarked zero`,
              );
              assert.equal(text.includes("<") || text.includes(">"), true);
            });
          }
        }
      }
    }
  });

  it("marks a tiny amount with the smallest displayable unit, in the locale's shape", () => {
    assert.equal(
      formatTokenAmount(1n, {
        locale: "en",
        decimals: 7,
        maxFractionDigits: 2,
      }),
      "<0.01",
    );
    assert.equal(
      formatTokenAmount(1n, {
        locale: "de",
        decimals: 7,
        maxFractionDigits: 4,
      }),
      "<0,0001",
    );
    assert.equal(
      formatTokenAmount(1n, {
        locale: "en",
        decimals: 7,
        maxFractionDigits: 0,
      }),
      "<1",
    );
    assert.equal(
      formatTokenAmount(-1n, {
        locale: "en",
        decimals: 7,
        maxFractionDigits: 2,
      }),
      ">-0.01",
    );
  });

  it("leaves exact zero, and amounts that show a digit, unmarked", () => {
    assert.equal(
      formatTokenAmount(0n, {
        locale: "en",
        decimals: 7,
        maxFractionDigits: 2,
      }),
      "0",
    );
    assert.equal(
      formatTokenAmount(100_000n, {
        locale: "en",
        decimals: 7,
        maxFractionDigits: 2,
      }),
      "0.01",
    );
    assert.equal(
      formatTokenAmount(99_999n, {
        locale: "en",
        decimals: 7,
        maxFractionDigits: 2,
      }),
      "<0.01",
    );
    assert.equal(
      formatTokenAmount(12_345_678n, {
        locale: "en",
        decimals: 7,
        maxFractionDigits: 2,
      }),
      "1.23",
    );
  });

  it("a tiny rate is marked approximate, never an exact zero", () => {
    assert.equal(formatRational(1n, 10n ** 12n, 6), "≈0");
    assert.equal(formatRational(0n, 7n, 6), "0");
    assert.equal(formatRational(1n, 3n, 2), "≈0.33");
    assert.equal(formatRational(1n, 4n, 2), "0.25");
  });

  it("handles zero decimals and zero fraction digits", () => {
    for (const v of POSITIVE) {
      const text = formatTokenAmount(v, {
        locale: "en",
        decimals: 0,
        maxFractionDigits: 0,
        useGrouping: false,
      });
      assert.equal(text, v.toString());
    }
  });
});

describe("values beyond float precision", () => {
  it("format and parse exactly above 2^53 smallest units, up to i128", () => {
    const big = POSITIVE.filter((v) => v > 2n ** 53n);
    assert.ok(big.length > 40);
    for (const v of big) {
      counted(() => {
        assert.notEqual(
          BigInt(Number(v)),
          v === I128_MAX ? 0n : v === 2n ** 53n + 1n ? 2n ** 53n + 1n : -1n,
          "sanity: not float-exact",
        );
        const reference =
          `${v / 10n ** 7n}.${(v % 10n ** 7n).toString().padStart(7, "0")}`.replace(
            /\.?0+$/,
            (m) => (m.startsWith(".") ? "" : m.replace(/0+$/, "")),
          );
        const text = formatStroops(v, "en", { useGrouping: false });
        assert.equal(text, reference.replace(/\.$/, ""));
        assert.equal(formatAmount(v, 7), text);
        const parsed = parseTokenAmount(text, "en", {
          decimals: STROOP_DECIMALS,
        });
        assert.ok(
          parsed.ok && parsed.value === v,
          `${v} did not survive "${text}"`,
        );
      });
    }
  });

  it("the extremes round-trip: 2^53 +/- 1, i128 max and min", () => {
    for (const v of [
      2n ** 53n - 1n,
      2n ** 53n,
      2n ** 53n + 1n,
      I128_MAX,
      I128_MIN,
      -I128_MAX,
    ]) {
      for (const locale of LOCALES) {
        const text = formatTokenAmount(v, { locale });
        assert.equal(
          displayedValue(text, locale, STROOP_DECIMALS),
          v,
          `${locale}: ${v}`,
        );
      }
    }
  });
});

describe("locale invariance", () => {
  it("separators and digit systems never change the numeric value", () => {
    for (const v of SIGNED) {
      const reference = formatTokenAmount(v, {
        locale: "en",
        useGrouping: false,
      });
      const referenceValue = displayedValue(reference, "en", STROOP_DECIMALS);
      for (const locale of LOCALES) {
        for (const useGrouping of [true, false]) {
          counted(() => {
            const text = formatTokenAmount(v, { locale, useGrouping });
            assert.equal(
              displayedValue(text, locale, STROOP_DECIMALS),
              referenceValue,
              `${locale} grouping=${useGrouping}: "${text}"`,
            );
          });
        }
      }
    }
  });

  it("minimum fraction digits pad with zeros without changing the value", () => {
    for (const locale of LOCALES) {
      for (const v of POSITIVE) {
        counted(() => {
          const text = formatTokenAmount(v, { locale, minFractionDigits: 2 });
          assert.equal(displayedValue(text, locale, STROOP_DECIMALS), v);
        });
      }
    }
  });
});

describe("regressions found by the property suite", () => {
  it("hi-IN's secondary grouping parses back (3;2;2 grouping used to be bad-grouping)", () => {
    for (const [v, text] of [
      [123_456_780_000n, "12,345.678"],
      [12_345_678_901_234_567_890n, "12,34,56,78,90,123.456789"],
      [1_000_000_000_000n, "1,00,000"],
    ] as Array<[bigint, string]>) {
      const formatted = formatTokenAmount(v, { locale: "hi-IN" });
      const parsed = parseTokenAmount(formatted, "hi-IN");
      assert.ok(
        parsed.ok && parsed.value === v,
        `"${formatted}" did not parse back (${text})`,
      );
    }
    // Plain triplets still parse, in every locale.
    for (const locale of LOCALES) {
      const parsed = parseTokenAmount(
        formatTokenAmount(12_345_678_900_000n, { locale }),
        locale,
      );
      assert.ok(parsed.ok && parsed.value === 12_345_678_900_000n, locale);
    }
    // Malformed grouping is still rejected.
    for (const bad of ["1,2,3", "12,34,5678", "1234,56,789"]) {
      const parsed = parseTokenAmount(bad, "hi-IN");
      assert.ok(!parsed.ok && parsed.reason === "bad-grouping", `"${bad}"`);
    }
  });
});

describe("generator coverage and determinism", () => {
  it("covers zero, one unit, 2^53 +/- 1, i128 limits and both signs", () => {
    for (const must of [
      0n,
      1n,
      2n ** 53n - 1n,
      2n ** 53n + 1n,
      I128_MAX,
      I128_MIN,
    ]) {
      assert.ok(SIGNED.includes(must), `generator is missing ${must}`);
    }
    assert.ok(SIGNED.some((v) => v < 0n) && SIGNED.some((v) => v > 0n));
    assert.ok(
      new Set(PRECISIONS.map((p) => p.decimals)).size === DECIMALS.length,
    );
    assert.ok(PRECISIONS.some((p) => p.decimals === 0 && p.max === 0));
  });

  it("is deterministic for a fixed seed", () => {
    assert.deepEqual(amounts(160, SEED), amounts(160, SEED));
    assert.notDeepEqual(amounts(160, SEED), amounts(160, SEED + 1));
  });

  it("reports the seed and case count", (t) => {
    t.diagnostic(
      `seed 0x${SEED.toString(16)}, ${cases} property cases, ${LOCALES.length} locales, ${PRECISIONS.length} precisions, ${SIGNED.length} amounts`,
    );
    assert.ok(cases > 10_000);
  });
});
