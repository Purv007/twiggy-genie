import type { ErrorRequestHandler, RequestHandler } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { ZodError, type z } from "zod";
import type { Db } from "../db/client.js";
import { AppError } from "../errors.js";
import { authenticateToken } from "../services/auth.js";
import type { Actor } from "../services/context.js";

export function bearerToken(header: string | undefined): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  return m?.[1] ?? null;
}

/** Requires a valid bearer token (session, mcp or eval). `kinds` narrows which token types may call. */
export function requireAuth(db: Db, kinds?: readonly string[]): RequestHandler {
  return async (req, _res, next) => {
    const raw = bearerToken(req.headers.authorization);
    if (!raw) throw new AppError("UNAUTHENTICATED", "Missing bearer token.", { hint: "Send 'Authorization: Bearer <token>'." });
    const identity = await authenticateToken(db, raw);
    if (!identity) throw new AppError("UNAUTHENTICATED", "Invalid, expired or revoked token.");
    if (kinds && !kinds.includes(identity.kind)) {
      throw new AppError("UNAUTHENTICATED", "This token type cannot be used here.", { hint: "Log in to get a session token." });
    }
    req.identity = identity;
    next();
  };
}

export const actorOf = (req: Express.Request): Actor => ({ userId: req.identity!.userId, source: "rest" });

const limiterJson = (message: string) => ({ error: { code: "RATE_LIMITED", message } });

export interface RateLimits {
  /** all /api calls per IP per minute */
  api: number;
  /** signup and login attempts per IP per minute */
  auth: number;
  /** POST /api/eval/token per IP per minute */
  eval: number;
  /** MCP calls per token per minute */
  mcp: number;
  /** Genie chat messages per token per 10 minutes (protects the free AI quota) */
  genie: number;
}

export const DEFAULT_RATE_LIMITS: RateLimits = { api: 300, auth: 20, eval: 60, mcp: 240, genie: 40 };

const limiter = (limit: number, message: string) =>
  rateLimit({ windowMs: 60_000, limit, standardHeaders: "draft-7", legacyHeaders: false, message: limiterJson(message) });

/** Built per app instance so each test app (and each deploy) has its own counters. */
export function createLimiters(limits: RateLimits) {
  return {
    api: limiter(limits.api, "Too many requests. Slow down."),
    auth: limiter(limits.auth, "Too many attempts. Wait a minute and try again."),
    eval: limiter(limits.eval, "Too many token requests."),
    // MCP clients are keyed by their token, so one noisy agent cannot starve the others behind a shared IP
    mcp: rateLimit({
      windowMs: 60_000,
      limit: limits.mcp,
      standardHeaders: "draft-7",
      legacyHeaders: false,
      keyGenerator: (req) => bearerToken(req.headers.authorization) ?? ipKeyGenerator(req.ip ?? ""),
      message: { jsonrpc: "2.0", error: { code: -32029, message: "Too many requests. Slow down." }, id: null },
    }),
    genie: rateLimit({
      windowMs: 600_000,
      limit: limits.genie,
      standardHeaders: "draft-7",
      legacyHeaders: false,
      keyGenerator: (req) => bearerToken(req.headers.authorization) ?? ipKeyGenerator(req.ip ?? ""),
      message: limiterJson("You are chatting very fast. Give Genie a minute."),
    }),
  };
}
export type Limiters = ReturnType<typeof createLimiters>;

export function parse<S extends z.ZodType>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data);
  if (!r.success) throw zodToAppError(r.error);
  return r.data;
}

function zodToAppError(err: ZodError): AppError {
  const issues = err.issues.map((i) => ({ field: i.path.join("."), message: i.message }));
  const first = issues[0];
  return new AppError("VALIDATION", first ? `${first.field ? first.field + ": " : ""}${first.message}` : "Invalid input.", {
    details: { issues },
  });
}

/** Query strings are all text; convert the known numeric and boolean keys before schema validation. */
export function coerceQuery(
  query: Record<string, unknown>,
  keys: { numbers?: readonly string[]; booleans?: readonly string[] },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(query)) {
    if (typeof v !== "string") continue;
    if (keys.numbers?.includes(k)) out[k] = v.trim() === "" ? undefined : Number(v);
    else if (keys.booleans?.includes(k)) out[k] = v === "true" || v === "1" ? true : v === "false" || v === "0" ? false : v;
    else out[k] = v;
  }
  return out;
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.status).json(err.toJSON());
    return;
  }
  if (err instanceof ZodError) {
    const e = zodToAppError(err);
    res.status(e.status).json(e.toJSON());
    return;
  }
  // malformed JSON bodies
  if (err && typeof err === "object" && (err as { type?: string }).type === "entity.parse.failed") {
    res.status(400).json(new AppError("VALIDATION", "Request body is not valid JSON.").toJSON());
    return;
  }
  console.error("[http] unhandled error:", err instanceof Error ? (err.stack ?? err.message) : err);
  res.status(500).json(new AppError("INTERNAL", "Something went wrong on our side.").toJSON());
};
