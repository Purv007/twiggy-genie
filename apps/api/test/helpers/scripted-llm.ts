import type { LlmChunk, LlmClient, LlmRequest, Part, Usage } from "../../src/genie/llm.js";

export interface Reply {
  text?: string;
  calls?: { name: string; args: Record<string, unknown>; id?: string }[];
  /** throw this instead of answering */
  fail?: unknown;
  usage?: Partial<Usage>;
}

export interface ScriptContext {
  req: LlmRequest;
  /** how many model calls have happened so far across the whole test (0-based) */
  call: number;
}

/**
 * A stand-in for the real model: the test decides what the "model" says and which tools it calls, so the agent loop
 * (gate, history, streaming, limits) can be tested deterministically, including a model that misbehaves.
 * It also attaches a fake thought signature to every function call, to verify signatures are replayed untouched.
 */
export class ScriptedLlm implements LlmClient {
  readonly requests: LlmRequest[] = [];
  constructor(private readonly respond: (ctx: ScriptContext) => Reply | Promise<Reply>) {}

  async *stream(req: LlmRequest): AsyncGenerator<LlmChunk> {
    const call = this.requests.length;
    this.requests.push({ system: req.system, tools: req.tools, contents: structuredClone(req.contents) });
    const r = await this.respond({ req, call });
    if (r.fail) throw r.fail;

    const parts: Part[] = [];
    if (r.text) {
      const mid = Math.ceil(r.text.length / 2);
      yield { type: "text", delta: r.text.slice(0, mid) };
      if (r.text.length > mid) yield { type: "text", delta: r.text.slice(mid) };
      parts.push({ text: r.text });
    }
    (r.calls ?? []).forEach((c, i) => {
      parts.push({ functionCall: { ...(c.id ? { id: c.id } : {}), name: c.name, args: c.args }, thoughtSignature: `SIG-${call}-${i}` });
    });
    yield { type: "final", parts, usage: { promptTokens: 100, outputTokens: 20, thoughtTokens: 0, ...r.usage }, model: "scripted-model" };
  }
}

/** The most recent result a tool returned, read back out of the history the model was sent. */
export function lastToolResult(req: LlmRequest, name: string): any {
  for (let i = req.contents.length - 1; i >= 0; i--) {
    for (const p of [...req.contents[i]!.parts].reverse()) {
      if (p.functionResponse?.name === name) return (p.functionResponse.response as any).result ?? { error: (p.functionResponse.response as any).error };
    }
  }
  return undefined;
}

/** Plays a fixed list of replies, one per model call, then says "ok". */
export const playbook = (...replies: Reply[]) => new ScriptedLlm(({ call }) => replies[call] ?? { text: "ok" });
