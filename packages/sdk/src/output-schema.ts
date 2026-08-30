// Output-schema validation + commitment for structured inference.
//
// `dev.cocore.inference.dispatch` accepts an optional `outputSchema` — a
// JSON Schema (draft 2020-12) the model's output must conform to. Two
// concerns live here so every edge (AppView XRPC, console route, SDK
// callers) validates and commits identically:
//
//   * `validateOutputSchema` — the "reject invalid JSON Schema" rule. A
//     schema must be a JSON object (the atproto data model already
//     rejects non-objects for `unknown` fields; this re-checks for
//     callers outside lexicon validation), fit the size cap, and
//     compile against the draft 2020-12 meta-schema. Compilation also
//     rejects unresolvable `$ref`s, so only self-contained schemas
//     pass — a receipt must stay verifiable offline.
//
//   * `outputSchemaCommitment` — SHA-256 (lowercase hex) over a
//     JCS-style canonical form of the schema: keys sorted
//     lexicographically, no insignificant whitespace, ECMAScript number
//     serialization. This is deliberately NOT `canonical.ts` (the
//     signed-record serializer forbids floats, which a schema may
//     legitimately contain, e.g. `"multipleOf": 0.5`) — receipts sign
//     over the *commitment string*, never over the schema itself, so
//     the signed-record rules are unaffected.

import { Ajv2020 } from "ajv/dist/2020.js";

import { sha256Hex } from "./publish.ts";

/** Hard cap on a schema's canonical size. Keeps the advisor's 1 MiB
 *  `/jobs` body budget for the sealed prompt and bounds meta-schema
 *  compilation cost at the public edge. */
export const MAX_OUTPUT_SCHEMA_BYTES = 32 * 1024;

export type OutputSchemaValidation =
  | { ok: true; schema: Record<string, unknown> }
  | { ok: false; reason: string };

/** Validate a candidate `outputSchema` value. Returns the narrowed
 *  schema object on success, or a human-readable reason on failure —
 *  the caller maps failures to the lexicon's `InvalidSchema` error. */
export function validateOutputSchema(value: unknown): OutputSchemaValidation {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "outputSchema must be a JSON object" };
  }
  const schema = value as Record<string, unknown>;
  let canonical: string;
  try {
    canonical = stableSchemaStringify(schema);
  } catch (e) {
    return { ok: false, reason: `outputSchema is not serializable: ${(e as Error).message}` };
  }
  const bytes = new TextEncoder().encode(canonical).byteLength;
  if (bytes > MAX_OUTPUT_SCHEMA_BYTES) {
    return {
      ok: false,
      reason: `outputSchema is ${bytes} bytes canonicalized; the limit is ${MAX_OUTPUT_SCHEMA_BYTES}`,
    };
  }
  // A fresh Ajv per call: instances cache compiled schemas by `$id`, and a
  // shared instance would make one request's schema collide with another's.
  // `strict: false` accepts unknown keywords (they're legal JSON Schema and
  // engines simply ignore what they don't support); compilation still
  // enforces the meta-schema and resolvable refs.
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  try {
    ajv.compile(schema);
  } catch (e) {
    return {
      ok: false,
      reason: `outputSchema is not a valid JSON Schema: ${(e as Error).message}`,
    };
  }
  return { ok: true, schema };
}

/** SHA-256 (lowercase hex) over the canonical schema bytes — the value
 *  stamped onto the job record as `outputSchemaCommitment`. */
export async function outputSchemaCommitment(schema: Record<string, unknown>): Promise<string> {
  return sha256Hex(new TextEncoder().encode(stableSchemaStringify(schema)));
}

/** JCS-style stringify: recursively sorted object keys, no whitespace,
 *  numbers serialized the ECMAScript way (what `JSON.stringify` does —
 *  which is exactly RFC 8785's number rule). Rejects values JSON cannot
 *  carry rather than silently dropping them, so a commitment never
 *  covers less than the caller supplied. */
export function stableSchemaStringify(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
    case "number":
    case "string": {
      const out = JSON.stringify(value);
      if (out === undefined || (typeof value === "number" && !Number.isFinite(value))) {
        throw new Error("non-finite number in schema");
      }
      return out;
    }
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((v) => stableSchemaStringify(v)).join(",")}]`;
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort();
      const fields = keys
        .filter((k) => obj[k] !== undefined)
        .map((k) => `${JSON.stringify(k)}:${stableSchemaStringify(obj[k])}`);
      return `{${fields.join(",")}}`;
    }
    default:
      throw new Error(`value of type ${typeof value} cannot appear in a JSON schema`);
  }
}
