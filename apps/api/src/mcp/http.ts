import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Router, type RequestHandler } from "express";
import type { Db } from "../db/client.js";
import { bearerToken } from "../http/middleware.js";
import { authenticateToken } from "../services/auth.js";
import type { SimConfig } from "../services/simulator.js";
import { createMcpServer } from "./server.js";

const jsonRpcError = (code: number, message: string) => ({ jsonrpc: "2.0" as const, error: { code, message }, id: null });

/**
 * Remote MCP endpoint (Streamable HTTP, stateless).
 *  - authenticated per user with a bearer token (see README for how to get one)
 *  - stateless: a fresh server per request, no session to lose when a free host restarts or sleeps
 *  - plain JSON responses (no long-lived SSE stream), which survive proxies and cold starts
 */
export function mcpRouter(db: Db, sim: SimConfig, limiter: RequestHandler): Router {
  const r = Router();

  r.post("/mcp", limiter, async (req, res) => {
    const raw = bearerToken(req.headers.authorization);
    const identity = raw ? await authenticateToken(db, raw) : null;
    if (!identity) {
      res
        .status(401)
        .set("WWW-Authenticate", 'Bearer realm="twiggy"')
        .json(jsonRpcError(-32001, 'Unauthorized. Send "Authorization: Bearer <token>". Get a token from POST /api/eval/token or from your Twiggy account.'));
      return;
    }

    // audit label only: lets the guardrail log tell Genie's calls from external clients
    const source = req.headers["x-twiggy-client"] === "genie" ? "genie" : "mcp";
    const server = createMcpServer(db, { userId: identity.userId, source }, sim);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("[mcp] request failed:", err instanceof Error ? (err.stack ?? err.message) : err);
      if (!res.headersSent) res.status(500).json(jsonRpcError(-32603, "Internal server error"));
    }
  });

  const notAllowed: RequestHandler = (_req, res) => {
    res.status(405).set("Allow", "POST").json(jsonRpcError(-32000, "Method not allowed. This server is stateless: use POST /mcp."));
  };
  r.get("/mcp", notAllowed);
  r.delete("/mcp", notAllowed);
  return r;
}
