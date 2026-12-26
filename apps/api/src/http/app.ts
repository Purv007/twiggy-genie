import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import type { SimConfig } from "../services/simulator.js";
import { DEFAULT_RATE_LIMITS, createLimiters, errorHandler, type RateLimits } from "./middleware.js";
import { authRoutes } from "./routes-auth.js";
import { commerceRoutes } from "./routes-commerce.js";
import { orderRoutes } from "./routes-orders.js";
import { mcpRouter } from "../mcp/http.js";
import type { LlmClient } from "../genie/llm.js";
import { genieRoutes } from "./routes-genie.js";

export interface AppConfig {
  corsOrigins: string[];
  sim: SimConfig;
  rateLimits?: Partial<RateLimits>;
  /** the model behind Genie; null switches Genie off (the endpoint then answers 503) */
  genie?: { llm: LlmClient | null };
}

export function createApp(db: Db, config: AppConfig): Express {
  const limiters = createLimiters({ ...DEFAULT_RATE_LIMITS, ...config.rateLimits });
  const app = express();
  app.set("trust proxy", 1); // Render terminates TLS in front of us; needed for correct client IPs in rate limits
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes(origin)),
      allowedHeaders: ["Authorization", "Content-Type", "Accept", "Mcp-Protocol-Version", "Mcp-Session-Id", "X-Twiggy-Client"],
      exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"],
      maxAge: 600,
    }),
  );
  app.use(express.json({ limit: "100kb" }));

  // Liveness: answers instantly and NEVER touches the database, so uptime pings do not keep Neon awake.
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", uptime_seconds: Math.round(process.uptime()) });
  });
  // Readiness: checks the database.
  app.get("/ready", async (_req, res) => {
    await db.execute(sql`select 1`);
    res.json({ status: "ready" });
  });

  app.get("/", (_req, res) => {
    res.json({
      name: "Twiggy Genie API",
      status: "ok",
      mcp_endpoint: "/mcp",
      health: "/health",
      docs: "https://github.com/Purv007/twiggy-genie#readme",
    });
  });

  app.use(mcpRouter(db, config.sim, limiters.mcp));
  app.use("/api", limiters.api);
  app.use("/api", authRoutes(db, limiters));
  app.use("/api", commerceRoutes(db));
  app.use("/api", orderRoutes(db, config.sim));
  app.use("/api", genieRoutes(db, config.sim, config.genie?.llm ?? null, limiters));

  app.use((_req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "No such endpoint." } });
  });
  app.use(errorHandler);
  return app;
}
