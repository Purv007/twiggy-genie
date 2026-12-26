import { ApiError } from "@google/genai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { GeminiLlm, GeminiTimeoutError, appendPart, classifyFailure, sanitizeSchema, toToolDeclarations, type GeminiClientLike } from "../src/genie/gemini.js";
import { LlmUnavailableError, type LlmChunk, type LlmRequest, type Part } from "../src/genie/llm.js";
import { AddToCartInput, SearchRestaurantsInput } from "../src/schemas.js";

const req: LlmRequest = {
  system: "be nice",
  contents: [{ role: "user", parts: [{ text: "hi" }] }],
  tools: [{ name: "view_cart", description: "d", parametersJsonSchema: { type: "object", properties: {} } }],
};

const chunk = (parts: object[], usage?: object) => ({ candidates: [{ content: { role: "model", parts } }], usageMetadata: usage }) as never;
const apiError = (status: number, message = "boom") => new ApiError({ message, status });

async function collect(llm: GeminiLlm, r: LlmRequest = req): Promise<LlmChunk[]> {
  const out: LlmChunk[] = [];
  for await (const c of llm.stream(r)) out.push(c);
  return out;
}

/** A fake SDK client: each call pops the next behaviour for that model and records the request. */
function fakeClient(behaviour: Record<string, ((params: any) => AsyncGenerator<any> | Promise<AsyncGenerator<any>>)[]>) {
  const calls: { model: string; params: any }[] = [];
  const client: GeminiClientLike = {
    models: {
      async generateContentStream(params: any) {
        calls.push({ model: params.model, params });
        const next = behaviour[params.model]?.shift();
        if (!next) throw apiError(404, "model not found");
        return (await next(params)) as never;
      },
    },
  };
  return { client, calls };
}
async function* gen(...chunks: unknown[]) {
  for (const c of chunks) yield c;
}
async function* genThenThrow(first: unknown, err: unknown) {
  yield first;
  throw err;
}

describe("sanitizeSchema / toToolDeclarations", () => {
  it("drops keys Gemini does not accept but keeps property names, even ones that look like keywords", () => {
    const s = sanitizeSchema({
      $schema: "x", type: "object", additionalProperties: false, title: "T",
      properties: { default: { type: "string", default: "a", description: "d" }, n: { type: "integer", minimum: 1, maximum: 9, default: 3 } },
      required: ["default"],
    });
    expect(s).toEqual({
      type: "object",
      properties: { default: { type: "string", description: "d" }, n: { type: "integer", minimum: 1, maximum: 9 } },
      required: ["default"],
    });
  });

  it("our real tool schemas survive intact: required fields, enums and descriptions", () => {
    const decl = toToolDeclarations([
      { name: "add_to_cart", description: "x", inputSchema: z.toJSONSchema(AddToCartInput, { io: "input" }) },
      { name: "search_restaurants", description: "y", inputSchema: z.toJSONSchema(SearchRestaurantsInput, { io: "input" }) },
    ]);
    const add = decl[0]!.parametersJsonSchema as any;
    expect(add.type).toBe("object");
    expect(add.required).toContain("dish_id");
    expect(add.properties.mode.enum).toEqual(["add", "set"]);
    expect(add.properties.dish_id.description).toContain("D0042");
    const text = JSON.stringify(decl);
    for (const banned of ["$schema", "additionalProperties", '"default"', '"title"']) expect(text).not.toContain(banned);
    expect((decl[1]!.parametersJsonSchema as any).properties.sort_by.enum).toContain("eta");
  });
});

describe("appendPart", () => {
  it("joins plain text pieces", () => {
    const parts: Part[] = [];
    appendPart(parts, { text: "Hel" });
    appendPart(parts, { text: "lo" });
    expect(parts).toEqual([{ text: "Hello" }]);
  });
  it("never merges a part that carries a thought signature or a function call", () => {
    const parts: Part[] = [];
    appendPart(parts, { text: "a" });
    appendPart(parts, { text: "b", thoughtSignature: "SIG1" });
    appendPart(parts, { text: "c" });
    appendPart(parts, { functionCall: { name: "view_cart", args: {} }, thoughtSignature: "SIG2" });
    appendPart(parts, { text: "d" });
    expect(parts).toEqual([
      { text: "a" },
      { text: "b", thoughtSignature: "SIG1" },
      { text: "c" },
      { functionCall: { name: "view_cart", args: {} }, thoughtSignature: "SIG2" },
      { text: "d" },
    ]);
  });
  it("copies parts so later mutation cannot corrupt stored history", () => {
    const parts: Part[] = [];
    const original: Part = { functionCall: { name: "x", args: { a: 1 } } };
    appendPart(parts, original);
    (original.functionCall!.args as any).a = 2;
    expect((parts[0]!.functionCall!.args as any).a).toBe(1);
  });
});

describe("classifyFailure", () => {
  it("separates daily quota from a per-minute limit", () => {
    expect(classifyFailure(apiError(429, "Quota exceeded: GenerateRequestsPerDay")).kind).toBe("skip");
    const day = classifyFailure(apiError(429, "exceeded daily quota")) as any;
    const min = classifyFailure(apiError(429, "Resource exhausted")) as any;
    expect(day.cooldownMs).toBeGreaterThan(min.cooldownMs);
  });
  it("skips on server errors, unknown models and rejected requests; aborts are fatal", () => {
    expect(classifyFailure(apiError(503)).kind).toBe("skip");
    expect((classifyFailure(apiError(404)) as any).why).toContain("genie:models");
    expect(classifyFailure(apiError(400, "bad schema")).kind).toBe("skip");
    const abort = new Error("aborted"); abort.name = "AbortError";
    expect(classifyFailure(abort).kind).toBe("fatal");
    expect(classifyFailure(new TypeError("fetch failed")).kind).toBe("skip");
  });
});

describe("GeminiLlm", () => {
  it("streams text deltas, then one final turn with merged parts, usage and the model used", async () => {
    const { client, calls } = fakeClient({
      m1: [() => gen(chunk([{ text: "Hel" }]), chunk([{ text: "lo " }]), chunk([{ text: "there" }, { functionCall: { name: "view_cart", args: {} }, thoughtSignature: "S" }], { promptTokenCount: 50, candidatesTokenCount: 9, thoughtsTokenCount: 4 }))],
    });
    const llm = new GeminiLlm({ models: ["m1"], client });
    const out = await collect(llm);
    expect(out.filter((c) => c.type === "text").map((c: any) => c.delta).join("")).toBe("Hello there");
    const final = out.at(-1) as any;
    expect(final.type).toBe("final");
    expect(final.model).toBe("m1");
    expect(final.usage).toEqual({ promptTokens: 50, outputTokens: 9, thoughtTokens: 4 });
    expect(final.parts).toEqual([{ text: "Hello there" }, { functionCall: { name: "view_cart", args: {} }, thoughtSignature: "S" }]);
    // the request carried the system prompt, history and tool declarations
    expect(calls[0]!.params.config.systemInstruction).toBe("be nice");
    expect(calls[0]!.params.contents).toEqual(req.contents);
    expect(calls[0]!.params.config.tools[0].functionDeclarations[0].name).toBe("view_cart");
    expect(calls[0]!.params.config.temperature).toBeUndefined();
  });

  it("never yields or stores thought summaries", async () => {
    const { client } = fakeClient({ m1: [() => gen(chunk([{ text: "secret reasoning", thought: true }, { text: "Answer" }]))] });
    const out = await collect(new GeminiLlm({ models: ["m1"], client }));
    expect((out.at(-1) as any).parts).toEqual([{ text: "Answer" }]);
    expect(out.filter((c) => c.type === "text")).toHaveLength(1);
  });

  it("falls back to the next model on 429, and remembers: the cooled-down model is not retried", async () => {
    const { client, calls } = fakeClient({
      m1: [() => { throw apiError(429, "rate limited"); }],
      m2: [() => gen(chunk([{ text: "one" }])), () => gen(chunk([{ text: "two" }]))],
    });
    const llm = new GeminiLlm({ models: ["m1", "m2"], client });
    expect(((await collect(llm)).at(-1) as any).model).toBe("m2");
    expect(((await collect(llm)).at(-1) as any).model).toBe("m2");
    expect(calls.map((c) => c.model)).toEqual(["m1", "m2", "m2"]); // m1 was tried once only
  });

  it("falls back on unknown model ids (404) and server errors", async () => {
    const quick = { sleep: async () => {} };
    const { client } = fakeClient({ m2: [() => gen(chunk([{ text: "ok" }])), () => gen(chunk([{ text: "ok" }]))], m3: [() => gen(chunk([{ text: "ok" }]))] });
    expect(((await collect(new GeminiLlm({ models: ["nope", "m2"], client, ...quick }))).at(-1) as any).model).toBe("m2");
    const { client: c2 } = fakeClient({ a: [() => { throw apiError(503); }, () => { throw apiError(503); }], b: [() => gen(chunk([{ text: "ok" }]))] });
    expect(((await collect(new GeminiLlm({ models: ["a", "b"], client: c2, ...quick }))).at(-1) as any).model).toBe("b");
  });

  it("does NOT fall back once text has reached the user (it would repeat the answer)", async () => {
    const { client, calls } = fakeClient({
      m1: [() => genThenThrow(chunk([{ text: "Partial " }]), apiError(503, "stream died"))],
      m2: [() => gen(chunk([{ text: "should not be used" }]))],
    });
    const llm = new GeminiLlm({ models: ["m1", "m2"], client });
    const seen: string[] = [];
    await expect((async () => { for await (const c of llm.stream(req)) if (c.type === "text") seen.push(c.delta); })()).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(seen).toEqual(["Partial "]);
    expect(calls.map((c) => c.model)).toEqual(["m1"]);
  });

  it("raises LlmUnavailableError naming every model when none can answer", async () => {
    const { client } = fakeClient({ a: [() => { throw apiError(429, "quota per day"); }], b: [() => { throw apiError(500); }, () => { throw apiError(500); }] });
    const err = await collect(new GeminiLlm({ models: ["a", "b"], client, sleep: async () => {} })).catch((e) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(err.message).toContain("a: daily quota used up");
    expect(err.message).toContain("b: model service error 500");
    expect(err.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("an abort is rethrown as is, not turned into a fallback", async () => {
    const abort = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    const { client, calls } = fakeClient({ a: [() => { throw abort; }], b: [() => gen(chunk([{ text: "x" }]))] });
    await expect(collect(new GeminiLlm({ models: ["a", "b"], client }))).rejects.toBe(abort);
    expect(calls).toHaveLength(1);
  });

  it("keeps each model under its per-minute window: waits when briefly full, skips when the wait is long", async () => {
    let clock = 1_000_000;
    const slept: number[] = [];
    const { client, calls } = fakeClient({
      a: [() => gen(chunk([{ text: "1" }])), () => gen(chunk([{ text: "2" }])), () => gen(chunk([{ text: "3" }]))],
      b: [() => gen(chunk([{ text: "b" }]))],
    });
    const llm = new GeminiLlm({
      models: ["a", "b"], client, requestsPerMinute: 2, now: () => clock,
      sleep: async (ms) => { slept.push(ms); clock += ms; },
    });
    await collect(llm); clock += 1000;
    await collect(llm); clock += 1000;
    // third call within the minute: window (2) is full and the oldest entry frees up in ~58 s: too long, use model b
    const third = (await collect(llm)).at(-1) as any;
    expect(third.model).toBe("b");
    expect(slept).toEqual([]);
    // 55 s later the oldest request has aged out of the window, so model a is usable again with no waiting
    clock += 59_000;
    expect(((await collect(llm)).at(-1) as any).model).toBe("a");
    expect(calls.map((c) => c.model)).toEqual(["a", "a", "b", "a"]);
  });

  it("waits a short time instead of skipping when the window frees up soon", async () => {
    let clock = 5_000_000;
    const slept: number[] = [];
    const { client } = fakeClient({ a: [() => gen(chunk([{ text: "1" }])), () => gen(chunk([{ text: "2" }]))] });
    const llm = new GeminiLlm({ models: ["a"], client, requestsPerMinute: 1, now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; } });
    await collect(llm);
    clock += 55_000; // oldest request frees up in 5 s
    expect(((await collect(llm)).at(-1) as any).model).toBe("a");
    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeGreaterThan(4_000);
    expect(slept[0]).toBeLessThan(6_000);
  });

  it("passes the thinking level through when configured", async () => {
    const { client, calls } = fakeClient({ m1: [() => gen(chunk([{ text: "x" }]))] });
    await collect(new GeminiLlm({ models: ["m1"], client, thinkingLevel: "low" }));
    expect(calls[0]!.params.config.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
  });
});

/** A stream that never produces anything until the request is cancelled, like a stalled or retrying model. */
function hangUntilAborted(params: any): AsyncGenerator<any> {
  return (async function* () {
    await new Promise<never>((_, reject) => {
      const signal: AbortSignal = params.config.abortSignal;
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  })();
}
async function* textThenHang(params: any, text: string) {
  yield chunk([{ text }]);
  yield* hangUntilAborted(params);
}

describe("timeouts: a stalled model must never stall Genie", () => {
  it("a model that never starts answering is abandoned and the next model is used", async () => {
    const { client, calls } = fakeClient({ slow: [hangUntilAborted], fast: [() => gen(chunk([{ text: "hi" }])), () => gen(chunk([{ text: "again" }]))] });
    const llm = new GeminiLlm({ models: ["slow", "fast"], client, firstChunkTimeoutMs: 40 });
    const started = Date.now();
    const out = await collect(llm);
    expect((out.at(-1) as any).model).toBe("fast");
    expect(Date.now() - started).toBeLessThan(1500);
    // and it is cooled down, so the next message does not wait on it again
    expect(((await collect(llm)).at(-1) as any).model).toBe("fast");
    expect(calls.map((c) => c.model)).toEqual(["slow", "fast", "fast"]);
  });

  it("a stream that goes quiet after some text ends with a clear error and does NOT repeat the answer on another model", async () => {
    const { client, calls } = fakeClient({ m1: [(p) => textThenHang(p, "Partial answer ")], m2: [() => gen(chunk([{ text: "never used" }]))] });
    const llm = new GeminiLlm({ models: ["m1", "m2"], client, firstChunkTimeoutMs: 1000, idleTimeoutMs: 40 });
    const seen: string[] = [];
    await expect((async () => { for await (const c of llm.stream(req)) if (c.type === "text") seen.push(c.delta); })()).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(seen).toEqual(["Partial answer "]);
    expect(calls.map((c) => c.model)).toEqual(["m1"]);
  });

  it("the caller leaving is still an abort, not a timeout: no fallback, original error rethrown", async () => {
    const { client, calls } = fakeClient({ m1: [hangUntilAborted], m2: [() => gen(chunk([{ text: "x" }]))] });
    const llm = new GeminiLlm({ models: ["m1", "m2"], client, firstChunkTimeoutMs: 5000 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const err = await collect(llm, { ...req, signal: ac.signal }).catch((e) => e);
    expect(err).not.toBeInstanceOf(LlmUnavailableError);
    expect(err).not.toBeInstanceOf(GeminiTimeoutError);
    expect(err.name).toBe("AbortError");
    expect(calls.map((c) => c.model)).toEqual(["m1"]);
  });

  it("turns the SDK's own retries off (they can stall a request for minutes) and hands it a cancellable signal", async () => {
    const { client, calls } = fakeClient({ m1: [() => gen(chunk([{ text: "ok" }]))] });
    await collect(new GeminiLlm({ models: ["m1"], client }));
    const config = calls[0]!.params.config;
    expect(config.httpOptions).toEqual({ retryOptions: { attempts: 1 } });
    expect(config.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it("classifies a timeout as a recoverable model failure with a cooldown", () => {
    const action = classifyFailure(new GeminiTimeoutError("m1", 30_000)) as any;
    expect(action.kind).toBe("skip");
    expect(action.cooldownMs).toBe(60_000);
    expect(action.why).toContain("timed out after 30 s");
  });

  it("reports every model's timeout when none answers in time", async () => {
    const { client } = fakeClient({ a: [hangUntilAborted], b: [hangUntilAborted] });
    const err = await collect(new GeminiLlm({ models: ["a", "b"], client, firstChunkTimeoutMs: 30 })).catch((e) => e);
    expect(err).toBeInstanceOf(LlmUnavailableError);
    expect(err.message).toMatch(/a: timed out/);
    expect(err.message).toMatch(/b: timed out/);
  });
});

describe("one quick retry for brief glitches (matters when only one model is usable)", () => {
  it("a single 503 on the only model is retried once and the user never notices", async () => {
    const slept: number[] = [];
    const { client, calls } = fakeClient({ only: [() => { throw apiError(503, "high demand"); }, () => gen(chunk([{ text: "Here you go" }]))] });
    const llm = new GeminiLlm({ models: ["only"], client, sleep: async (ms) => { slept.push(ms); } });
    const out = await collect(llm);
    expect((out.at(-1) as any).model).toBe("only");
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([1000]);
  });

  it("a dropped connection is retried once too", async () => {
    const { client, calls } = fakeClient({ only: [() => { throw new TypeError("fetch failed"); }, () => gen(chunk([{ text: "ok" }]))] });
    const out = await collect(new GeminiLlm({ models: ["only"], client, sleep: async () => {} }));
    expect((out.at(-1) as any).type).toBe("final");
    expect(calls).toHaveLength(2);
  });

  it("two failures in a row end the attempt and cool the model down", async () => {
    const { client, calls } = fakeClient({ only: [() => { throw apiError(503); }, () => { throw apiError(503); }, () => gen(chunk([{ text: "later" }]))] });
    const llm = new GeminiLlm({ models: ["only"], client, sleep: async () => {} });
    await expect(collect(llm)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(calls).toHaveLength(2);
    // cooling down: the next message does not hammer the struggling model
    await expect(collect(llm)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(calls).toHaveLength(2);
  });

  it("is NOT retried for quota, unknown models or timeouts (a second try would only waste time)", async () => {
    for (const failure of [apiError(429, "rate limited"), apiError(404, "gone"), apiError(400, "bad request")]) {
      const { client, calls } = fakeClient({ only: [() => { throw failure; }, () => gen(chunk([{ text: "x" }]))] });
      await expect(collect(new GeminiLlm({ models: ["only"], client, sleep: async () => {} }))).rejects.toBeInstanceOf(LlmUnavailableError);
      expect(calls).toHaveLength(1);
    }
    const { client, calls } = fakeClient({ only: [hangUntilAborted, () => gen(chunk([{ text: "x" }]))] });
    await expect(collect(new GeminiLlm({ models: ["only"], client, firstChunkTimeoutMs: 30 }))).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(calls).toHaveLength(1);
  });

  it("never retries after text has reached the user", async () => {
    const { client, calls } = fakeClient({ only: [() => genThenThrow(chunk([{ text: "Half " }]), apiError(503)), () => gen(chunk([{ text: "dupe" }]))] });
    await expect(collect(new GeminiLlm({ models: ["only"], client, sleep: async () => {} }))).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(calls).toHaveLength(1);
  });

  it("a retry still respects the per-minute window", async () => {
    let clock = 9_000_000;
    const { client, calls } = fakeClient({ only: [() => { throw apiError(503); }, () => gen(chunk([{ text: "x" }]))] });
    const llm = new GeminiLlm({ models: ["only"], client, requestsPerMinute: 1, now: () => clock, sleep: async (ms) => { clock += ms; } });
    // the first attempt uses the only slot in the window, so the retry is refused and the model is reported busy
    await expect(collect(llm)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(calls).toHaveLength(1);
  });
});
