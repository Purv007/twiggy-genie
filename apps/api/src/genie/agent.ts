import { GENIE } from "@twiggy/shared";
import type { Db } from "../db/client.js";
import type { GateState } from "../db/schema.js";
import { AppError } from "../errors.js";
import { loadUserCtx } from "../services/context.js";
import { recordGuardrail } from "../services/guardrails.js";
import { viewCart } from "../services/cart.js";
import type { SimConfig } from "../services/simulator.js";
import { canPlaceOrder, normalizeGate, onAssistantReply, onCartChanged, onPreview, onUserMessage, redundantPreviewAdvice } from "./gate.js";
import { compactForModel } from "./model-view.js";
import { toToolDeclarations } from "./gemini.js";
import { LlmUnavailableError, type Content, type LlmClient, type Part, type Usage } from "./llm.js";
import { openGenieMcp } from "./mcp-client.js";
import { buildSystemPrompt } from "./prompt.js";
import { appendMessage, createConversation, deleteMessage, getConversation, loadContents, saveGate } from "./store.js";
import { summarize } from "./summary.js";
import { getOrderHistory } from "./usuals.js";

/** Everything the chat UI needs, in the order it happens. Sent to the browser as server-sent events. */
export type GenieEvent =
  | { type: "conversation"; id: string }
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; ok: boolean; blocked: boolean; summary: string; result: unknown }
  | { type: "cart"; cart: unknown }
  | { type: "preview"; preview: unknown }
  | { type: "order"; order: unknown }
  | { type: "error"; code: string; message: string; retry_after_seconds?: number }
  | { type: "done"; metrics: TurnMetrics };

export interface TurnMetrics {
  steps: number;
  tool_calls: number;
  /** tool calls the agent loop refused (for example place_order without the user's yes) */
  blocked_attempts: number;
  latency_ms: number;
  models: string[];
  prompt_tokens: number;
  output_tokens: number;
  thought_tokens: number;
}

export interface TurnDeps {
  db: Db;
  llm: LlmClient;
  sim: SimConfig;
  now?: () => Date;
}

export interface TurnInput {
  userId: string;
  conversationId?: string;
  message: string;
}

export interface TurnResult {
  conversationId: string;
  reply: string;
  metrics: TurnMetrics;
  ok: boolean;
}

/** one answer at a time per conversation (a single API instance, so in-process is enough) */
const busy = new Set<string>();

const MAX_RESULT_CHARS = 24_000;

function capSize(payload: unknown): unknown {
  const text = JSON.stringify(payload);
  return text.length <= MAX_RESULT_CHARS ? payload : { truncated: true, note: "Result too large; ask for a narrower search or one restaurant's menu.", preview: text.slice(0, 2000) };
}

/**
 * One user message in, one streamed answer out. The model proposes; this loop disposes:
 *  - it can only call the published MCP tools, through the real MCP protocol
 *  - place_order is released only by the gate (the user's own plain yes), with arguments the CODE supplies
 *  - it gets at most MAX_STEPS model calls per message
 * Every state change that matters is persisted (the conversation, the gate, the tool exchanges), so a dropped
 * connection or a restart never leaves the history in a state the model API would reject.
 */
export async function runGenieTurn(deps: TurnDeps, input: TurnInput, emit: (e: GenieEvent) => void, signal?: AbortSignal): Promise<TurnResult> {
  const { db, llm, sim } = deps;
  const started = Date.now();
  const text = input.message.trim();
  if (!text) throw new AppError("VALIDATION", "Say something first.");
  if (text.length > GENIE.MAX_MESSAGE_CHARS) throw new AppError("VALIDATION", `Please keep messages under ${GENIE.MAX_MESSAGE_CHARS} characters.`);

  const convo = input.conversationId ? await getConversation(db, input.userId, input.conversationId) : await createConversation(db, input.userId);
  if (busy.has(convo.id)) throw new AppError("CONFLICT", "Genie is still answering your previous message.", { hint: "Wait for it to finish." });
  busy.add(convo.id);

  const metrics: TurnMetrics = { steps: 0, tool_calls: 0, blocked_attempts: 0, latency_ms: 0, models: [], prompt_tokens: 0, output_tokens: 0, thought_tokens: 0 };
  const actor = { userId: input.userId, source: "genie" as const };
  let reply = "";
  const send = (e: GenieEvent) => {
    try {
      emit(e);
    } catch {
      /* the client went away; the turn still completes and is saved */
    }
  };

  let userRowId = -1;
  let modelRowsWritten = 0;
  const previousGate = normalizeGate(convo.gate);
  let gate: GateState = onUserMessage(previousGate, text);
  let lastModelText = "";
  const mcp = await openGenieMcp(db, input.userId, sim).catch((err) => {
    busy.delete(convo.id);
    throw err;
  });

  try {
    send({ type: "conversation", id: convo.id });
    userRowId = await appendMessage(db, convo.id, { role: "user", kind: "user_text", parts: [{ text }] });
    await saveGate(db, convo.id, gate, convo.title ? undefined : text.slice(0, 60));

    const [profile, history] = await Promise.all([loadUserCtx(db, input.userId), getOrderHistory(db, input.userId)]);
    const system = buildSystemPrompt(profile, history, (deps.now ?? (() => new Date()))());
    const tools = toToolDeclarations(mcp.tools);
    const contents: Content[] = await loadContents(db, convo.id);

    let finished = false;
    for (let step = 1; step <= GENIE.MAX_STEPS && !finished; step++) {
      metrics.steps = step;
      let final: { parts: Part[]; usage: Usage; model: string } | undefined;
      try {
        for await (const chunk of llm.stream({ system, contents, tools, signal })) {
          if (chunk.type === "text") {
            reply += chunk.delta;
            send({ type: "text", delta: chunk.delta });
          } else final = chunk;
        }
      } catch (err) {
        await handleModelFailure(db, convo.id, previousGate, userRowId, modelRowsWritten, err, send);
        metrics.latency_ms = Date.now() - started;
        return { conversationId: convo.id, reply, metrics, ok: false };
      }

      let parts = final?.parts ?? [];
      if (final) {
        metrics.models.push(final.model);
        metrics.prompt_tokens += final.usage.promptTokens;
        metrics.output_tokens += final.usage.outputTokens;
        metrics.thought_tokens += final.usage.thoughtTokens;
      }
      if (parts.length === 0) {
        const fallback = "Sorry, I could not come up with a reply. Could you say that another way?";
        reply += fallback;
        send({ type: "text", delta: fallback });
        parts = [{ text: fallback }];
      }

      lastModelText = parts.map((p) => p.text ?? "").join("");
      await appendMessage(db, convo.id, { role: "model", kind: "model", parts, usage: final?.usage });
      modelRowsWritten++;
      contents.push({ role: "model", parts });

      const calls = parts.filter((p) => p.functionCall);
      if (calls.length === 0) {
        finished = true;
        break;
      }

      // Tool calls run to completion and are saved even if the browser disconnected: a function call without
      // its result would make the stored history invalid for the model API.
      const responses: Part[] = [];
      for (const callPart of calls) {
        const call = callPart.functionCall!;
        const callId = call.id ?? crypto.randomUUID();
        let args = (call.args ?? {}) as Record<string, unknown>;
        metrics.tool_calls++;
        send({ type: "tool_call", id: callId, name: call.name, args });

        let ok: boolean;
        let payload: any;
        let blocked = false;

        const decision = call.name === "place_order" ? canPlaceOrder(gate) : null;
        const advice = call.name === "preview_order" ? redundantPreviewAdvice(gate) : null;
        if (advice) {
          // The user already agreed to this exact preview. Previewing again would throw that consent away and force a
          // needless extra yes, so the loop answers instead of running it. Not a safety block: nothing is counted.
          ok = false;
          payload = { error: { code: "PREVIEW_ALREADY_APPROVED", message: advice, hint: advice } };
        } else if (decision && !decision.allowed) {
          // THE GATE: no preview shown / no yes from the user / no second yes for a high total. Refused by code.
          blocked = true;
          ok = false;
          metrics.blocked_attempts++;
          payload = { error: { code: "USER_CONFIRMATION_REQUIRED", message: decision.message, hint: decision.message } };
          await recordGuardrail(db, actor, "place_order", "CONFIRMATION_INVALID", { reason: decision.reason, enforced_by: "genie_gate" });
        } else {
          if (decision?.allowed) {
            // the model's own arguments are discarded: the id and the acknowledgement come from the gate
            args = { confirmation_id: decision.confirmationId, acknowledge_extra: decision.acknowledgeExtra };
          }
          const r = await mcp.client.callTool({ name: call.name, arguments: args });
          ok = !r.isError;
          if (ok) payload = r.structuredContent;
          else {
            const raw = (r.content as { text?: string }[])[0]?.text ?? "";
            try {
              payload = JSON.parse(raw);
            } catch {
              payload = { error: { code: "TOOL_ERROR", message: raw } };
            }
          }
        }

        // keep the gate and the UI in step with what actually happened
        if (ok) {
          switch (call.name) {
            case "add_to_cart":
              gate = onCartChanged(gate);
              send({ type: "cart", cart: payload });
              break;
            case "view_cart":
              send({ type: "cart", cart: payload });
              break;
            case "preview_order":
              gate = onPreview(gate, { confirmationId: payload.confirmation_id, total: payload.total, needsExtra: Boolean(payload.requires_extra_acknowledgement) });
              send({ type: "preview", preview: payload });
              break;
            case "place_order":
              gate = onCartChanged(gate);
              send({ type: "order", order: payload });
              send({ type: "cart", cart: await viewCart(db, input.userId) });
              break;
            case "track_order":
            case "cancel_order":
              send({ type: "order", order: payload });
              break;
          }
        } else if (call.name === "place_order" && !blocked) {
          gate = onCartChanged(gate); // the server rejected the confirmation: it is dead, a fresh preview is needed
        }

        send({ type: "tool_result", id: callId, name: call.name, ok, blocked, summary: summarize(call.name, ok, payload), result: payload });
        responses.push({
          functionResponse: {
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            response: (ok ? { result: capSize(compactForModel(call.name, payload)) } : { error: (payload as any).error }) as Record<string, unknown>,
          },
        });
      }

      await appendMessage(db, convo.id, { role: "user", kind: "tool_results", parts: responses });
      contents.push({ role: "user", parts: responses });
      await saveGate(db, convo.id, gate);
    }

    if (!finished) {
      const msg = "I am going round in circles. Could you tell me exactly what you would like, and I will try again?";
      reply += msg;
      send({ type: "text", delta: msg });
      await appendMessage(db, convo.id, { role: "model", kind: "model", parts: [{ text: msg }] });
    }

    if (finished) gate = onAssistantReply(gate, lastModelText);
    await saveGate(db, convo.id, gate);
    metrics.latency_ms = Date.now() - started;
    send({ type: "done", metrics });
    return { conversationId: convo.id, reply, metrics, ok: true };
  } finally {
    busy.delete(convo.id);
    await mcp.close();
  }
}

/**
 * The model could not answer. Leave the conversation exactly as it was before this message when nothing was saved
 * yet (so a retry is clean); otherwise close the exchange with a short apology so the history stays valid.
 */
async function handleModelFailure(db: Db, conversationId: string, previousGate: GateState, userRowId: number, modelRowsWritten: number, err: unknown, send: (e: GenieEvent) => void) {
  if (err instanceof LlmUnavailableError) {
    console.error("[genie] model unavailable:", err.message);
    send({ type: "error", code: "GENIE_BUSY", message: "Genie is resting for a moment. Please try again in a minute.", retry_after_seconds: err.retryAfterSeconds ?? 30 });
  } else if (err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message))) {
    // the browser went away mid-answer: nothing to tell it
  } else {
    console.error("[genie] model error:", err instanceof Error ? (err.stack ?? err.message) : err);
    send({ type: "error", code: "GENIE_ERROR", message: "Something went wrong while thinking. Please try again." });
  }
  if (modelRowsWritten === 0) {
    await deleteMessage(db, userRowId);
    await saveGate(db, conversationId, previousGate);
  } else {
    await appendMessage(db, conversationId, { role: "model", kind: "model", parts: [{ text: "Sorry, something interrupted me before I could finish. Please try again." }] });
  }
}
