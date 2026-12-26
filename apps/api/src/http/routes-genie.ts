import { Router } from "express";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { AppError } from "../errors.js";
import { runGenieTurn, type GenieEvent } from "../genie/agent.js";
import { LlmUnavailableError, type LlmClient } from "../genie/llm.js";
import { deleteConversation, getConversation, listConversations, loadTranscript } from "../genie/store.js";
import type { SimConfig } from "../services/simulator.js";
import { parse, requireAuth, type Limiters } from "./middleware.js";
import { openSse } from "./sse.js";

const ChatInput = z.object({
  message: z.string().trim().min(1, "say something first").max(1000, "keep it under 1000 characters"),
  conversation_id: z.string().uuid().optional(),
});

export function genieRoutes(db: Db, sim: SimConfig, llm: LlmClient | null, limiters: Limiters): Router {
  const r = Router();
  r.use(requireAuth(db));

  /**
   * Streamed chat. The response is a text/event-stream whose events are the GenieEvent types
   * (conversation, text, tool_call, tool_result, cart, preview, order, error, done).
   */
  r.post("/genie/chat", limiters.genie, async (req, res) => {
    if (!llm) {
      throw new AppError("GENIE_UNAVAILABLE", "Genie is not switched on for this server.", { hint: "The server needs GEMINI_API_KEY." });
    }
    const input = parse(ChatInput, req.body);
    const userId = req.identity!.userId;
    if (input.conversation_id) await getConversation(db, userId, input.conversation_id); // plain JSON 404 before the stream starts

    const sse = openSse(res);
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    try {
      await runGenieTurn({ db, llm, sim }, { userId, conversationId: input.conversation_id, message: input.message }, (e: GenieEvent) => sse.send(e.type, e), abort.signal);
    } catch (err) {
      if (err instanceof AppError) sse.send("error", { type: "error", code: err.code, message: err.message });
      else if (err instanceof LlmUnavailableError) sse.send("error", { type: "error", code: "GENIE_BUSY", message: "Genie is resting for a moment. Please try again shortly." });
      else {
        console.error("[genie] turn failed:", err instanceof Error ? (err.stack ?? err.message) : err);
        sse.send("error", { type: "error", code: "GENIE_ERROR", message: "Something went wrong. Please try again." });
      }
    } finally {
      sse.end();
    }
  });

  r.get("/genie/conversations", async (req, res) => {
    res.json({ conversations: await listConversations(db, req.identity!.userId) });
  });

  r.get("/genie/conversations/:id", async (req, res) => {
    res.json(await loadTranscript(db, req.identity!.userId, String(req.params.id)));
  });

  r.delete("/genie/conversations/:id", async (req, res) => {
    await deleteConversation(db, req.identity!.userId, String(req.params.id));
    res.status(204).end();
  });

  return r;
}
