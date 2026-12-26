import { ApiError, GoogleGenAI, ThinkingLevel, type GenerateContentResponse } from "@google/genai";
import { LlmUnavailableError, type LlmChunk, type LlmClient, type LlmRequest, type Part, type ToolDeclaration, type Usage } from "./llm.js";

/**
 * Gemini adapter: the ONLY file that knows about Gemini.
 *  - tries the configured models in order; a model that is out of quota, unavailable or unknown is put on a short
 *    cooldown and the next one is used (each model has its own free-tier quota)
 *  - keeps a per-model requests-per-minute window below the free-tier limit, waiting briefly or skipping when full
 *  - never falls back after text has already streamed to the user (that would duplicate the answer)
 *  - returns the model's turn exactly as received, so thought signatures can be replayed (Gemini 3 requires it)
 */

export interface GeminiClientLike {
  models: { generateContentStream(params: any): Promise<AsyncGenerator<GenerateContentResponse>> };
}

export interface GeminiOptions {
  apiKey?: string;
  /** model ids in order of preference, e.g. ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"] */
  models: string[];
  /** stay below the free-tier requests-per-minute of each model */
  requestsPerMinute?: number;
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
  /** give up on a model that has not started answering after this long (default 20 s) */
  firstChunkTimeoutMs?: number;
  /** give up on a stream that goes quiet for this long between pieces (default 20 s) */
  idleTimeoutMs?: number;
  client?: GeminiClientLike;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const MAX_WAIT_MS = 8_000;

/** A model call that stalled. Treated like any other model failure: cool the model down and try the next one. */
export class GeminiTimeoutError extends Error {
  constructor(
    readonly model: string,
    readonly afterMs: number,
  ) {
    super(`${model} did not answer within ${Math.round(afterMs / 1000)} s`);
    this.name = "TimeoutError";
  }
}
const THINKING: Record<NonNullable<GeminiOptions["thinkingLevel"]>, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error("aborted"));
    });
  });

// ------------------------------------------------------------------ pure helpers (unit tested)

/** Keys Gemini's function-declaration schema understands. Anything else (defaults, $schema, ...) is dropped. */
const SCHEMA_KEYS = new Set(["type", "description", "properties", "required", "items", "enum", "minimum", "maximum", "minLength", "maxLength", "pattern", "minItems", "maxItems"]);

export function sanitizeSchema(schema: unknown): Record<string, unknown> {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema) as unknown as Record<string, unknown>;
  if (!schema || typeof schema !== "object") return schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === "properties" && v && typeof v === "object") {
      // property NAMES are free-form; only recurse into their schemas
      out.properties = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([name, sub]) => [name, sanitizeSchema(sub)]));
    } else if (SCHEMA_KEYS.has(k)) {
      out[k] = k === "items" ? sanitizeSchema(v) : v;
    }
  }
  return out;
}

export function toToolDeclarations(tools: { name: string; description?: string; inputSchema: unknown }[]): ToolDeclaration[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    parametersJsonSchema: sanitizeSchema(t.inputSchema),
  }));
}

/**
 * Appends a streamed part. Plain text pieces are joined; anything carrying a thought signature or a function call
 * stays a separate part, untouched, because the signature belongs to that exact part.
 */
export function appendPart(parts: Part[], next: Part): void {
  const last = parts[parts.length - 1];
  const plain = (p: Part | undefined): p is Part & { text: string } =>
    !!p && typeof p.text === "string" && !p.functionCall && !p.functionResponse && !p.thoughtSignature;
  if (plain(last) && plain(next)) {
    last.text += next.text;
    return;
  }
  parts.push(structuredClone(next));
}

/** `retryable`: a brief glitch worth one immediate second try on the same model (never for quota, unknown ids or timeouts). */
export type FailureAction = { kind: "skip"; cooldownMs: number; why: string; retryable?: boolean } | { kind: "fatal" };

/** What to do with a model after an API failure. */
export function classifyFailure(err: unknown): FailureAction {
  if (err instanceof GeminiTimeoutError) return { kind: "skip", cooldownMs: 60_000, why: `timed out after ${Math.round(err.afterMs / 1000)} s` };
  if (err instanceof ApiError) {
    const msg = err.message ?? "";
    if (err.status === 429) {
      const daily = /per ?day|daily|PerDay/i.test(msg);
      return { kind: "skip", cooldownMs: daily ? 30 * 60_000 : 20_000, why: daily ? "daily quota used up" : "rate limited" };
    }
    if (err.status >= 500) return { kind: "skip", cooldownMs: 15_000, why: `model service error ${err.status}`, retryable: true };
    if (err.status === 404) return { kind: "skip", cooldownMs: 60 * 60_000, why: "model id not found (run: pnpm --filter @twiggy/api genie:models)" };
    if (err.status === 400 || err.status === 403) return { kind: "skip", cooldownMs: 10 * 60_000, why: `request rejected (${err.status}): ${msg.slice(0, 200)}` };
    return { kind: "fatal" };
  }
  if (err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message))) return { kind: "fatal" };
  // network hiccup (fetch failed, socket reset, ...)
  return { kind: "skip", cooldownMs: 10_000, why: `network error: ${err instanceof Error ? err.message : String(err)}`, retryable: true };
}

// ------------------------------------------------------------------ the adapter
export class GeminiLlm implements LlmClient {
  private readonly ai: GeminiClientLike;
  private readonly models: string[];
  private readonly rpm: number;
  private readonly thinking?: ThinkingLevel;
  private readonly firstChunkTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly windows = new Map<string, number[]>();
  private readonly cooldownUntil = new Map<string, number>();

  constructor(opts: GeminiOptions) {
    if (opts.models.length === 0) throw new Error("GeminiLlm needs at least one model id");
    this.ai = opts.client ?? (new GoogleGenAI({ apiKey: opts.apiKey }) as unknown as GeminiClientLike);
    this.models = opts.models;
    this.rpm = opts.requestsPerMinute ?? 12;
    this.thinking = opts.thinkingLevel ? THINKING[opts.thinkingLevel] : undefined;
    this.firstChunkTimeoutMs = opts.firstChunkTimeoutMs ?? 20_000;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 20_000;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
  }

  /** True when the model may be called now (waiting up to a few seconds if its minute window is full). */
  private async acquire(model: string, signal?: AbortSignal): Promise<boolean> {
    if ((this.cooldownUntil.get(model) ?? 0) > this.now()) return false;
    const window = (this.windows.get(model) ?? []).filter((t) => t > this.now() - 60_000);
    if (window.length >= this.rpm) {
      const wait = (window[0] ?? 0) + 60_000 - this.now();
      if (wait > MAX_WAIT_MS) {
        this.windows.set(model, window);
        return false;
      }
      await this.sleep(Math.max(wait, 0) + 20, signal);
    }
    const fresh = (this.windows.get(model) ?? window).filter((t) => t > this.now() - 60_000);
    fresh.push(this.now());
    this.windows.set(model, fresh);
    return true;
  }

  async *stream(req: LlmRequest): AsyncGenerator<LlmChunk> {
    const problems: string[] = [];
    let lastError: unknown;

    for (const model of this.models) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (!(await this.acquire(model, req.signal))) {
          if (attempt === 1) problems.push(`${model}: busy or cooling down`);
          break;
        }
        let streamedText = false;
        try {
          for await (const chunk of this.generate(model, req)) {
            if (chunk.type === "text") streamedText = true;
            yield chunk;
          }
          return;
        } catch (err) {
          lastError = err;
          const action = classifyFailure(err);
          if (action.kind === "fatal") throw err;
          if (streamedText) throw new LlmUnavailableError("The model stopped in the middle of its answer. Please try again.", undefined, err);
          // a brief glitch (a 503 or a dropped connection): try the SAME model once more before giving up on it.
          // This matters when only one model is usable: without it a single hiccup would end the chat.
          if (action.retryable && attempt === 1) {
            console.error(`[genie] ${model} failed (${action.why}); retrying once`);
            await this.sleep(1000, req.signal);
            continue;
          }
          this.cooldownUntil.set(model, this.now() + action.cooldownMs);
          problems.push(`${model}: ${action.why}`);
          console.error(`[genie] ${model} failed (${action.why}); trying the next model`);
          break;
        }
      }
    }
    throw new LlmUnavailableError(`No model is available right now. ${problems.join("; ")}`, 30, lastError);
  }

  private async *generate(model: string, req: LlmRequest): AsyncGenerator<LlmChunk> {
    // One controller covers both the caller leaving and our own timeouts, so a stalled request is always cancelled.
    const ac = new AbortController();
    const onCallerAbort = () => ac.abort(req.signal?.reason ?? new Error("aborted"));
    if (req.signal?.aborted) onCallerAbort();
    req.signal?.addEventListener("abort", onCallerAbort, { once: true });

    let timedOutAfter = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOutAfter = ms;
        ac.abort(new GeminiTimeoutError(model, ms));
      }, ms);
    };

    const config: Record<string, unknown> = {
      systemInstruction: req.system,
      tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parametersJsonSchema })) }],
      abortSignal: ac.signal,
      // The SDK retries failed calls up to 5 times with waits growing to a minute. Here a failure should be fast:
      // the fallback chain moves on to the next model instead.
      httpOptions: { retryOptions: { attempts: 1 } },
    };
    // Google recommends the default temperature for Gemini 3, so none is set here.
    if (this.thinking) config.thinkingConfig = { thinkingLevel: this.thinking };

    try {
      arm(this.firstChunkTimeoutMs);
      const stream = await this.ai.models.generateContentStream({ model, contents: req.contents, config });

      const parts: Part[] = [];
      const usage: Usage = { promptTokens: 0, outputTokens: 0, thoughtTokens: 0 };

      for await (const chunk of stream) {
        arm(this.idleTimeoutMs);
        const meta = chunk.usageMetadata;
        if (meta) {
          usage.promptTokens = meta.promptTokenCount ?? usage.promptTokens;
          usage.outputTokens = meta.candidatesTokenCount ?? usage.outputTokens;
          usage.thoughtTokens = meta.thoughtsTokenCount ?? usage.thoughtTokens;
        }
        for (const raw of chunk.candidates?.[0]?.content?.parts ?? []) {
          const part = raw as Part;
          if (part.thought) continue; // thought summaries are never shown or stored
          if (typeof part.text === "string" && part.text.length > 0 && !part.functionCall) {
            yield { type: "text", delta: part.text };
          }
          appendPart(parts, part);
        }
      }
      yield { type: "final", parts, usage, model };
    } catch (err) {
      // our own timeout (not the caller leaving) becomes a normal, recoverable model failure
      if (timedOutAfter > 0 && !req.signal?.aborted) throw new GeminiTimeoutError(model, timedOutAfter);
      throw err;
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onCallerAbort);
    }
  }
}
