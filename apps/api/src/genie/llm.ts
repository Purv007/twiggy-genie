/**
 * The model interface the agent depends on. The agent never imports a vendor SDK; src/genie/gemini.ts is the
 * only file that knows about Gemini, and tests plug in a scripted model instead.
 */

export interface Part {
  text?: string;
  thought?: boolean;
  /** Gemini 3 returns this on function calls and requires it to be sent back unchanged */
  thoughtSignature?: string;
  functionCall?: { id?: string; name: string; args: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
  [key: string]: unknown;
}

export interface Content {
  role: "user" | "model";
  parts: Part[];
}

export interface ToolDeclaration {
  name: string;
  description: string;
  /** JSON Schema for the arguments */
  parametersJsonSchema: Record<string, unknown>;
}

export interface LlmRequest {
  system: string;
  contents: Content[];
  tools: ToolDeclaration[];
  signal?: AbortSignal;
}

export interface Usage {
  promptTokens: number;
  outputTokens: number;
  thoughtTokens: number;
}

export type LlmChunk =
  | { type: "text"; delta: string }
  /** the complete model turn, parts exactly as returned (needed to replay thought signatures) */
  | { type: "final"; parts: Part[]; usage: Usage; model: string };

export interface LlmClient {
  stream(req: LlmRequest): AsyncGenerator<LlmChunk>;
}

/** Thrown when no model could answer: every configured model is out of quota, unavailable or unknown. */
export class LlmUnavailableError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds?: number,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "LlmUnavailableError";
  }
}
