import { describe, expect, it } from "vitest";
import { checkVectors, cosine, DIMENSIONS, PolicyFormatError, splitRules, testEmbed, toVectorLiteral } from "../src/retrieval";

// Unit tests for the plain retrieval helpers. No database, no network.
describe("step 08 retrieval helpers", () => {
  it("splits a policy into one passage per numbered rule, keeping the rule number as the line", () => {
    const rules = splitRules("# Returns\n\n1. Within 14 days.\n2. Faulty goods\n   are replaced.\n3) Store credit only.");
    expect(rules).toEqual([
      { line: 1, content: "Within 14 days." },
      { line: 2, content: "Faulty goods are replaced." },
      { line: 3, content: "Store credit only." },
    ]);
  });

  it("refuses documents it can't cite properly", () => {
    expect(() => splitRules("no numbers here")).toThrow(PolicyFormatError);
    expect(() => splitRules("1. a\n1. b")).toThrow(/appears twice/);
    expect(() => splitRules("1. " + "x".repeat(13_000))).toThrow(/too long/);
  });

  it("checkVectors fails loudly unless every vector has exactly 1,024 numbers", () => {
    const ok = [new Array(DIMENSIONS).fill(0.1)];
    expect(checkVectors(ok, 1)).toBe(ok);
    expect(() => checkVectors([new Array(768).fill(0.1)], 1)).toThrow(/1024/);
    expect(() => checkVectors(ok, 2)).toThrow(/expected 2/);
    expect(() => checkVectors(undefined, 1)).toThrow();
    expect(() => checkVectors([[...new Array(DIMENSIONS - 1).fill(0), Number.NaN]], 1)).toThrow();
  });

  it("the test embedder is deterministic, 1,024 long, normalised, and ignores case, punctuation and plural -s", () => {
    const a = testEmbed("Returns within 14 days");
    expect(a).toHaveLength(DIMENSIONS);
    expect(testEmbed("Returns within 14 days")).toEqual(a);
    expect(Math.hypot(...a)).toBeCloseTo(1, 6);
    expect(cosine(a, testEmbed("RETURN within 14 days!"))).toBeGreaterThan(0.9);
    expect(cosine(a, testEmbed("cricket match score"))).toBe(0);
    expect(toVectorLiteral([0.5, -1])).toBe("[0.5,-1]");
  });
});
