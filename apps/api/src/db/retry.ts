/**
 * Neon suspends an idle database and wakes it on the next connection. The first connection after a long sleep can
 * fail or time out, and Drizzle wraps the real reason in a generic "Failed query". These helpers show the real
 * reason and retry the kinds of failure that disappear on their own.
 */

interface ChainLink {
  message: string;
  code?: string;
}

/** The error and every `cause` beneath it, outermost first. */
export function errorChain(err: unknown): ChainLink[] {
  const out: ChainLink[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur; i++) {
    if (typeof cur === "string") {
      out.push({ message: cur });
      break;
    }
    if (typeof cur !== "object") break;
    const e = cur as { message?: unknown; code?: unknown; cause?: unknown };
    out.push({ message: typeof e.message === "string" ? e.message : String(cur), code: typeof e.code === "string" ? e.code : undefined });
    cur = e.cause;
  }
  return out;
}

/** One readable line, for example: Failed query: CREATE SCHEMA ... | caused by: connect ETIMEDOUT 3.1.2.3:5432 (ETIMEDOUT) */
export function describeError(err: unknown): string {
  const [first, ...causes] = errorChain(err);
  if (!first) return "unknown error";
  const head = first.message.split("\n")[0] ?? first.message;
  const rest = causes.map((c) => `${c.message.split("\n")[0]}${c.code ? ` (${c.code})` : ""}`);
  return [head, ...(rest.length ? [`caused by: ${rest.join(" <- ")}`] : [])].join(" | ");
}

const TRANSIENT_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "57P01", "57P02", "57P03", "08000", "08001", "08003", "08004", "08006"]);
const TRANSIENT_MESSAGES = /connection terminated|timeout exceeded when trying to connect|terminating connection|server closed the connection|database system is (starting up|shutting down)|connection (reset|refused)|socket hang up/i;

/** True for connection-level failures that usually succeed when tried again (a database waking up, a network blip). */
export function isTransientDbError(err: unknown): boolean {
  return errorChain(err).some((c) => (c.code !== undefined && TRANSIENT_CODES.has(c.code)) || TRANSIENT_MESSAGES.test(c.message));
}

export interface RetryOptions {
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, err: unknown) => void;
}

export async function withDbRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 4;
  const delayMs = opts.delayMs ?? 3000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts || !isTransientDbError(err)) throw err;
      opts.onRetry?.(attempt, err);
      await sleep(delayMs * attempt);
    }
  }
}
