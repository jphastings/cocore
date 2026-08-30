import { describe, expect, it } from "vitest";

import {
  MAX_OUTPUT_SCHEMA_BYTES,
  outputSchemaCommitment,
  stableSchemaStringify,
  validateOutputSchema,
} from "./output-schema.ts";

describe("validateOutputSchema", () => {
  it("accepts a well-formed object schema", () => {
    const result = validateOutputSchema({
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        age: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    });
    expect(result.ok).toBe(true);
  });

  it("accepts an empty schema (matches anything)", () => {
    expect(validateOutputSchema({}).ok).toBe(true);
  });

  it("accepts schemas with floats (multipleOf)", () => {
    expect(validateOutputSchema({ type: "number", multipleOf: 0.5 }).ok).toBe(true);
  });

  it("rejects non-objects", () => {
    for (const bad of [true, false, null, 42, "schema", ["a"]]) {
      const result = validateOutputSchema(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("JSON object");
    }
  });

  it("rejects meta-schema violations", () => {
    // `type` must be a (list of) known type name(s).
    const result = validateOutputSchema({ type: "banana" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("not a valid JSON Schema");
  });

  it("rejects structurally-invalid keyword values", () => {
    const result = validateOutputSchema({ required: "name" });
    expect(result.ok).toBe(false);
  });

  it("rejects unresolvable $refs (schemas must be self-contained)", () => {
    const result = validateOutputSchema({ $ref: "https://example.com/elsewhere.json" });
    expect(result.ok).toBe(false);
  });

  it("accepts internal $refs via $defs", () => {
    const result = validateOutputSchema({
      type: "object",
      properties: { pet: { $ref: "#/$defs/pet" } },
      $defs: { pet: { type: "string" } },
    });
    expect(result.ok).toBe(true);
  });

  it("rejects schemas over the size cap", () => {
    const big = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 2000 }, (_, i) => [`key_${i}_${"x".repeat(20)}`, { type: "string" }]),
      ),
    };
    const result = validateOutputSchema(big);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(`${MAX_OUTPUT_SCHEMA_BYTES}`);
  });
});

describe("stableSchemaStringify", () => {
  it("sorts keys recursively and strips whitespace", () => {
    expect(stableSchemaStringify({ b: 1, a: { d: [2, 1], c: "x" } })).toBe(
      '{"a":{"c":"x","d":[2,1]},"b":1}',
    );
  });

  it("serializes floats the ECMAScript way", () => {
    expect(stableSchemaStringify({ multipleOf: 0.5 })).toBe('{"multipleOf":0.5}');
  });

  it("throws on non-finite numbers", () => {
    expect(() => stableSchemaStringify({ x: Number.POSITIVE_INFINITY })).toThrow();
  });
});

describe("outputSchemaCommitment", () => {
  it("is key-order independent", async () => {
    const a = await outputSchemaCommitment({ type: "object", required: ["x"] });
    const b = await outputSchemaCommitment({ required: ["x"], type: "object" });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("differs for different schemas", async () => {
    const a = await outputSchemaCommitment({ type: "object" });
    const b = await outputSchemaCommitment({ type: "array" });
    expect(a).not.toBe(b);
  });
});
