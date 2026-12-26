import { and, desc, eq } from "drizzle-orm";
import { GENIE } from "@twiggy/shared";
import type { Db } from "../db/client.js";
import { conversations, messages, type GateState } from "../db/schema.js";
import { AppError } from "../errors.js";
import { INITIAL_GATE } from "./gate.js";
import type { Content, Part, Usage } from "./llm.js";
import { summarize } from "./summary.js";

export type ConversationRow = typeof conversations.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;

export async function createConversation(db: Db, userId: string): Promise<ConversationRow> {
  const [row] = await db.insert(conversations).values({ userId, gate: INITIAL_GATE }).returning();
  return row!;
}

/** Conversations belong to one user; someone else's id looks like it does not exist. */
export async function getConversation(db: Db, userId: string, id: string): Promise<ConversationRow> {
  const valid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
  const [row] = valid ? await db.select().from(conversations).where(and(eq(conversations.id, id), eq(conversations.userId, userId))) : [];
  if (!row) throw new AppError("NOT_FOUND", "No such conversation.", { hint: "Start a new one by sending a message without conversation_id." });
  return row;
}

export async function appendMessage(
  db: Db,
  conversationId: string,
  m: { role: "user" | "model"; kind: "user_text" | "model" | "tool_results"; parts: Part[]; usage?: Usage },
): Promise<number> {
  const [row] = await db
    .insert(messages)
    .values({ conversationId, role: m.role, kind: m.kind, parts: m.parts, usage: m.usage ? { ...m.usage } : null })
    .returning({ id: messages.id });
  return row!.id;
}

export async function deleteMessage(db: Db, id: number): Promise<void> {
  await db.delete(messages).where(eq(messages.id, id));
}

export async function saveGate(db: Db, conversationId: string, gate: GateState, title?: string): Promise<void> {
  await db
    .update(conversations)
    .set({ gate, updatedAt: new Date(), ...(title ? { title } : {}) })
    .where(eq(conversations.id, conversationId));
}

const callKey = (p: Part) => p.functionCall?.id ?? p.functionCall?.name ?? "";

/**
 * Turns stored rows into a history the model API accepts, whatever happened before (a crash, a dropped connection):
 *  - starts at a user message (never in the middle of a tool exchange)
 *  - merges consecutive turns of the same role
 *  - answers any function call that never got a result with an "interrupted" result
 */
export function buildContents(rows: Pick<MessageRow, "role" | "kind" | "parts">[]): Content[] {
  const start = rows.findIndex((r) => r.kind === "user_text");
  const usable = start === -1 ? [] : rows.slice(start);

  const merged: Content[] = [];
  for (const r of usable) {
    const parts = r.parts as Part[];
    const last = merged[merged.length - 1];
    if (last && last.role === r.role) last.parts.push(...parts);
    else merged.push({ role: r.role as "user" | "model", parts: [...parts] });
  }

  const out: Content[] = [];
  for (let i = 0; i < merged.length; i++) {
    const c = merged[i]!;
    out.push(c);
    if (c.role !== "model") continue;
    const calls = c.parts.filter((p) => p.functionCall);
    if (calls.length === 0) continue;
    const next = merged[i + 1];
    const answered = new Set((next?.role === "user" ? next.parts : []).filter((p) => p.functionResponse).map((p) => p.functionResponse!.id ?? p.functionResponse!.name));
    const missing = calls.filter((p) => !answered.has(callKey(p)));
    if (missing.length === 0) continue;
    const synthetic: Part[] = missing.map((p) => ({
      functionResponse: { ...(p.functionCall!.id ? { id: p.functionCall!.id } : {}), name: p.functionCall!.name, response: { error: { code: "INTERRUPTED", message: "This step did not finish. Check the cart before continuing." } } },
    }));
    if (next?.role === "user") next.parts.unshift(...synthetic);
    else out.push({ role: "user", parts: synthetic });
  }
  return out;
}

export async function loadContents(db: Db, conversationId: string): Promise<Content[]> {
  const rows = await db
    .select({ id: messages.id, role: messages.role, kind: messages.kind, parts: messages.parts })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.id))
    .limit(GENIE.HISTORY_MESSAGES);
  return buildContents(rows.reverse());
}

export async function listConversations(db: Db, userId: string, limit = 20) {
  const rows = await db.select().from(conversations).where(eq(conversations.userId, userId)).orderBy(desc(conversations.updatedAt)).limit(limit);
  return rows.map((c) => ({ id: c.id, title: c.title, updated_at: c.updatedAt.toISOString() }));
}

export async function deleteConversation(db: Db, userId: string, id: string): Promise<void> {
  await getConversation(db, userId, id);
  await db.delete(conversations).where(eq(conversations.id, id));
}

export interface TranscriptMessage {
  role: "user" | "assistant";
  text: string;
  tool_calls?: { id: string; name: string; args: Record<string, unknown>; ok?: boolean; summary?: string }[];
}

/** What the chat UI shows when a conversation is reopened. */
export async function loadTranscript(db: Db, userId: string, id: string) {
  const convo = await getConversation(db, userId, id);
  const rows = await db.select().from(messages).where(eq(messages.conversationId, id)).orderBy(messages.id);
  const out: TranscriptMessage[] = [];
  for (const r of rows) {
    const parts = r.parts as Part[];
    if (r.kind === "user_text") out.push({ role: "user", text: parts.map((p) => p.text ?? "").join("") });
    else if (r.kind === "model") {
      out.push({
        role: "assistant",
        text: parts.map((p) => p.text ?? "").join(""),
        tool_calls: parts.filter((p) => p.functionCall).map((p) => ({ id: callKey(p), name: p.functionCall!.name, args: p.functionCall!.args ?? {} })),
      });
    } else {
      const lastAssistant = [...out].reverse().find((m) => m.role === "assistant");
      for (const p of parts) {
        const fr = p.functionResponse;
        const call = lastAssistant?.tool_calls?.find((c) => c.id === (fr?.id ?? fr?.name));
        if (fr && call) {
          const resp = fr.response as { error?: { code?: string; message?: string } };
          call.ok = !resp.error;
          try {
            call.summary = summarize(call.name, call.ok, resp.error ? { error: resp.error } : (fr.response as { result?: unknown }).result);
          } catch {
            call.summary = call.ok ? "ok" : "failed"; // a truncated or unexpected payload must never break replay
          }
        }
      }
    }
  }
  return {
    id: convo.id,
    title: convo.title,
    messages: out.filter((m) => m.text || m.tool_calls?.length),
    awaiting_confirmation: Boolean(convo.gate.preview && !convo.gate.yes),
    pending_preview: convo.gate.preview,
  };
}
