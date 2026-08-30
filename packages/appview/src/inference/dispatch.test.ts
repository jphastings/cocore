import { afterEach, describe, expect, it, vi } from "vitest";
import nacl from "tweetnacl";

import {
  NoProvidersConnectedError,
  NoProvidersForModelError,
  NoProvidersForSchemaError,
  ProviderPayoutsNotEligibleError,
  TargetProviderNotConnectedError,
  classifyDispatchError,
  filterByPayoutsEligibility,
  openFromProvider,
  runDispatch,
  sealToProvider,
  type DispatchEvent,
} from "./dispatch.ts";

describe("seal/open round-trip", () => {
  it("a prompt sealed to the provider opens back to plaintext", () => {
    const provider = nacl.box.keyPair();
    const ephemeral = nacl.box.keyPair();
    const plaintext = new TextEncoder().encode("hello, inference");

    const framed = sealToProvider(plaintext, provider.publicKey, ephemeral.secretKey);
    // The provider decrypts with its secret + the requester's ephemeral pub.
    const opened = openFromProvider(framed, ephemeral.publicKey, provider.secretKey);
    expect(opened).not.toBeNull();
    expect(new TextDecoder().decode(opened!)).toBe("hello, inference");
  });

  it("a tampered ciphertext fails to open", () => {
    const provider = nacl.box.keyPair();
    const ephemeral = nacl.box.keyPair();
    const framed = sealToProvider(
      new TextEncoder().encode("secret"),
      provider.publicKey,
      ephemeral.secretKey,
    );
    framed[framed.length - 1] ^= 0xff;
    expect(openFromProvider(framed, ephemeral.publicKey, provider.secretKey)).toBeNull();
  });

  it("a too-short frame is rejected without throwing", () => {
    const provider = nacl.box.keyPair();
    expect(openFromProvider(new Uint8Array(5), provider.publicKey, provider.secretKey)).toBeNull();
  });
});

describe("filterByPayoutsEligibility", () => {
  const rows = [{ did: "did:plc:a" }, { did: "did:plc:b" }, { did: "did:plc:c" }];

  it("passes through verbatim when no eligibility set", () => {
    expect(
      filterByPayoutsEligibility(rows, { payoutsEligibleDids: null, selfLoopExempt: null }),
    ).toEqual(rows);
  });

  it("keeps only eligible DIDs", () => {
    const out = filterByPayoutsEligibility(rows, {
      payoutsEligibleDids: new Set(["did:plc:b"]),
      selfLoopExempt: null,
    });
    expect(out.map((r) => r.did)).toEqual(["did:plc:b"]);
  });

  it("exempts the self-loop DID even when not in the eligible set", () => {
    const out = filterByPayoutsEligibility(rows, {
      payoutsEligibleDids: new Set(["did:plc:b"]),
      selfLoopExempt: "did:plc:a",
    });
    expect(out.map((r) => r.did).sort()).toEqual(["did:plc:a", "did:plc:b"]);
  });
});

describe("classifyDispatchError", () => {
  it("maps each known error class to its code", () => {
    expect(classifyDispatchError(new NoProvidersConnectedError())).toBe("no-providers-connected");
    expect(classifyDispatchError(new NoProvidersForModelError("m", 2))).toBe(
      "no-providers-for-model",
    );
    expect(classifyDispatchError(new TargetProviderNotConnectedError("did:plc:x"))).toBe(
      "target-provider-not-connected",
    );
    expect(classifyDispatchError(new ProviderPayoutsNotEligibleError("did:plc:y"))).toBe(
      "provider-payouts-not-eligible",
    );
  });

  it("falls back to advisor-transport for unknown errors", () => {
    expect(classifyDispatchError(new Error("socket hang up"))).toBe("advisor-transport");
  });

  it("maps NoProvidersForSchemaError to no-providers-for-schema", () => {
    expect(classifyDispatchError(new NoProvidersForSchemaError("m"))).toBe(
      "no-providers-for-schema",
    );
  });
});

describe("schema-constrained dispatch", () => {
  const ADVISOR = "http://advisor.test";
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** One connected, attested provider row. `structured` controls whether
   *  it advertises schema-enforcement for the model. */
  function providerRow(structured: boolean) {
    return {
      did: "did:plc:provider",
      machineId: "m1",
      machineLabel: "test-machine",
      encryptionPubKey: Buffer.from(nacl.box.keyPair().publicKey).toString("base64"),
      supportedModels: ["test-model"],
      ...(structured ? { structuredOutputModels: ["test-model"] } : {}),
      attestedAt: new Date().toISOString(),
      lastSeen: new Date().toISOString(),
    };
  }

  /** SSE body that immediately completes — enough for runDispatch to
   *  reach its `complete` event without a real provider. */
  function completeSse(): Response {
    const frame = `event: complete\ndata: ${JSON.stringify({
      tokensIn: 1,
      tokensOut: 2,
      receiptUri: "at://receipt",
    })}\n\n`;
    return new Response(new TextEncoder().encode(frame).buffer as ArrayBuffer, { status: 200 });
  }

  function deps(published: Array<Record<string, unknown>>) {
    return {
      advisorUrl: ADVISOR,
      exchangeDid: "did:web:exchange.test",
      transport: {
        publish: async (args: { record: Record<string, unknown> }) => {
          published.push(args.record);
          return { uri: `at://did:plc:req/x/${published.length}`, cid: `cid-${published.length}` };
        },
      },
      getProfile: async () => null,
    };
  }

  async function collect(events: AsyncGenerator<DispatchEvent>): Promise<DispatchEvent[]> {
    const out: DispatchEvent[] = [];
    for await (const ev of events) out.push(ev);
    return out;
  }

  const inputs = {
    did: "did:plc:req",
    model: "test-model",
    prompt: "structured please",
    maxTokensOut: 32,
    priceCeiling: { amount: 10, currency: "USD" },
    outputSchema: { type: "object", required: ["answer"] },
  };

  it("fails closed with no-providers-for-schema when no machine can enforce it", async () => {
    const jobsCalls: unknown[] = [];
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      if (u === `${ADVISOR}/providers`) return Response.json([providerRow(false)]);
      if (u === `${ADVISOR}/jobs`) {
        jobsCalls.push(init?.body);
        return completeSse();
      }
      throw new Error(`unexpected fetch ${u}`);
    }) as typeof fetch;

    const events = await collect(runDispatch(inputs, deps([])));
    const error = events.find((e) => e.kind === "error");
    expect(error).toBeDefined();
    if (error?.kind !== "error") throw new Error("unreachable");
    expect(error.code).toBe("no-providers-for-schema");
    // The job was published (commitment is stable) but never dispatched.
    expect(jobsCalls).toHaveLength(0);
  });

  it("routes to a schema-capable machine, carrying the schema on /jobs and the commitment on the job record", async () => {
    const jobsBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      if (u === `${ADVISOR}/providers`) return Response.json([providerRow(true)]);
      if (u === `${ADVISOR}/jobs`) {
        jobsBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return completeSse();
      }
      throw new Error(`unexpected fetch ${u}`);
    }) as typeof fetch;

    const published: Array<Record<string, unknown>> = [];
    const events = await collect(runDispatch(inputs, deps(published)));

    expect(events.some((e) => e.kind === "complete")).toBe(true);
    expect(jobsBodies).toHaveLength(1);
    expect(jobsBodies[0]!["outputSchema"]).toEqual(inputs.outputSchema);

    // paymentAuthorization then job; the job record commits to the schema.
    const job = published[1]!;
    expect(job["outputSchemaCommitment"]).toMatch(/^[0-9a-f]{64}$/);
  });
});
