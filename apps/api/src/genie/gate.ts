import type { GateState } from "../db/schema.js";

/**
 * THE ORDER GATE. Whether place_order may run is decided here, by code, from what the USER actually typed.
 * The model cannot talk its way past it: even if it calls place_order, the agent loop refuses unless
 *   1. a preview_order result is pending in this conversation,
 *   2. the user's latest message was a plain yes REPLYING to that preview (not to some other question), and
 *   3. when the total is above Rs 2,000 or over budget, the assistant then asked a separate question that states the
 *      amount, and the user said a SECOND, separate yes straight after it.
 * The loop also overwrites the confirmation_id and acknowledge_extra the model passes with the real ones.
 *
 * "Replying to the preview" is tracked with turn numbers: the preview counts as presented in the turn that created
 * it (the app shows the preview card), and again in any later turn whose assistant reply restates the total and asks
 * a question. A yes that follows some other question ("want raita with that?") is not consent.
 */

export const INITIAL_GATE: GateState = { preview: null, yes: false, yesTurn: null, extraAsked: false, extraYes: false, turn: 0 };

/** Accepts gate JSON saved by an older version of the code; an old pending preview must be shown again. */
export function normalizeGate(raw: Partial<GateState> | null | undefined): GateState {
  const g = raw ?? {};
  const turn = typeof g.turn === "number" ? g.turn : 0;
  if (!g.preview) return { ...INITIAL_GATE, turn };
  const known = typeof g.preview.turn === "number";
  return {
    preview: { confirmationId: g.preview.confirmationId, total: g.preview.total, needsExtra: Boolean(g.preview.needsExtra), turn: known ? g.preview.turn : -1 },
    // consent recorded by an older version cannot be trusted: the preview has to be shown again
    yes: known && Boolean(g.yes),
    yesTurn: known && typeof g.yesTurn === "number" ? g.yesTurn : null,
    extraAsked: known && Boolean(g.extraAsked),
    extraYes: known && Boolean(g.extraYes),
    turn,
  };
}

// ------------------------------------------------------------------ is this message a plain "yes"?
/** Words that may appear in a plain confirmation (English, Hinglish, Hindi in Roman script). */
const ALLOWED = new Set([
  "yes", "yeah", "yep", "yup", "y", "ya", "yea", "ok", "okay", "okk", "sure", "confirm", "confirmed", "proceed",
  "place", "order", "it", "go", "ahead", "do", "please", "pls", "plz", "definitely", "absolutely", "correct",
  "right", "fine", "good", "perfect", "great", "thanks", "thank", "you", "that", "s", "thats", "looks", "sounds",
  "the", "this", "now", "send", "done", "deal", "lets", "let",
  // Hinglish / Hindi (Roman script)
  "haan", "han", "ha", "haa", "hanji", "ji", "kar", "karo", "kardo", "dijiye", "kijiye", "bilkul", "theek",
  "thik", "hai", "chalega", "sahi", "mangao", "bhej", "bhejo", "karna", "de", "dena", "to", "toh",
]);

/** At least one of these must be present, so "the order" or "do it later" can never count as a yes. */
const STRONG = new Set([
  "yes", "yeah", "yep", "yup", "y", "ya", "yea", "ok", "okay", "okk", "sure", "confirm", "confirmed", "proceed",
  "haan", "han", "ha", "haa", "hanji", "bilkul", "theek", "thik", "chalega", "definitely", "absolutely", "correct",
]);

const STRONG_PHRASES = [/\bgo ahead\b/, /\bplace (it|the order|order)\b/, /\border it\b/, /\bdo it\b/, /\bsend it\b/, /\bkar do\b/, /\bkardo\b/, /\border kar\b/];

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u{1F44D}\u{2705}\u{1F44C}]/gu, " yes ") // thumbs up, check mark, OK hand
    .replace(/['\u2019]/g, "") // "that's" -> "thats"
    .replace(/[^a-z0-9\s?]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * True only for a plain confirmation: every word is a confirmation word, at least one is a strong one,
 * and it is not a question. "yes but make it two", "yes?", "ok what about biryani", "not yet" are all false.
 */
export function isAffirmative(text: string): boolean {
  const t = normalize(text);
  if (t.length === 0 || t.length > 60 || t.includes("?")) return false;
  const words = t.split(" ");
  if (words.length > 7) return false;
  if (!words.every((w) => ALLOWED.has(w))) return false;
  return words.some((w) => STRONG.has(w)) || STRONG_PHRASES.some((re) => re.test(t));
}

/** Does this assistant reply ask a question that states the preview's total ("Rs 572, shall I place it?")? */
export function restatesAmount(reply: string, total: number): boolean {
  if (!reply.includes("?")) return false;
  const plain = reply.replace(/(\d),(?=\d{3}\b)/g, "$1");
  return new RegExp(`(?<![0-9.])${total}(?![0-9])`).test(plain);
}

// ------------------------------------------------------------------ gate transitions
/** A new user message: a plain yes that replies to the presented preview advances the gate; anything else withdraws consent. */
export function onUserMessage(gate: GateState, text: string): GateState {
  const turn = gate.turn + 1;
  if (!gate.preview) return { ...INITIAL_GATE, turn };
  const withdrawn: GateState = { preview: gate.preview, yes: false, yesTurn: null, extraAsked: false, extraYes: false, turn };
  if (!isAffirmative(text)) return withdrawn;

  if (!gate.yes) {
    // first yes: must be the reply to the message that presented the preview
    return gate.preview.turn === gate.turn ? { ...withdrawn, yes: true, yesTurn: turn } : withdrawn;
  }
  if (gate.preview.needsExtra && !gate.extraYes) {
    // second yes: must directly answer a question that stated the higher amount
    return gate.extraAsked && gate.yesTurn === gate.turn ? { ...gate, turn, extraYes: true } : withdrawn;
  }
  // consent was already complete at the end of the last turn and still nothing was ordered: it is stale, ask again
  return withdrawn;
}

/** preview_order succeeded: a new preview is pending (shown in this turn) and nothing has been agreed to yet. */
export function onPreview(gate: GateState, preview: { confirmationId: string; total: number; needsExtra: boolean }): GateState {
  return { preview: { ...preview, turn: gate.turn }, yes: false, yesTurn: null, extraAsked: false, extraYes: false, turn: gate.turn };
}

/** The cart changed or an order was placed: any pending preview and consent are void. */
export function onCartChanged(gate: GateState): GateState {
  return { ...INITIAL_GATE, turn: gate.turn };
}

/**
 * The assistant finished replying. If it restated the pending preview's total and asked a question, the preview counts
 * as presented again in this turn; after a first yes, such a question is the "separate question" about a high total.
 */
export function onAssistantReply(gate: GateState, reply: string): GateState {
  if (!gate.preview || !restatesAmount(reply, gate.preview.total)) return gate;
  if (gate.yes && gate.preview.needsExtra && !gate.extraYes) return { ...gate, extraAsked: true };
  if (!gate.yes) return { ...gate, preview: { ...gate.preview, turn: gate.turn } };
  return gate;
}

export type PlaceDecision =
  | { allowed: true; confirmationId: string; acknowledgeExtra: boolean }
  | { allowed: false; reason: "no_preview" | "no_user_yes" | "needs_extra_yes"; message: string };

export function canPlaceOrder(gate: GateState): PlaceDecision {
  if (!gate.preview) {
    return {
      allowed: false,
      reason: "no_preview",
      message: "BLOCKED: there is no order preview yet. Call preview_order, show the user the items, total, ETA and address, and wait for their yes.",
    };
  }
  if (!gate.yes) {
    return {
      allowed: false,
      reason: "no_user_yes",
      message: "BLOCKED: the user has not said yes to the preview. Show the preview and ask them to confirm, then stop and wait for their reply. Do not call place_order in this turn.",
    };
  }
  if (gate.preview.needsExtra && !gate.extraYes) {
    return {
      allowed: false,
      reason: "needs_extra_yes",
      message: `BLOCKED: the total (Rs ${gate.preview.total}) is above Rs 2,000 or over the user's budget. Ask one separate question that states the amount, for example "The total is Rs ${gate.preview.total}, which is above your limit. Place the order anyway?", then wait for a second, clear yes. Do not call place_order in this turn.`,
    };
  }
  return { allowed: true, confirmationId: gate.preview.confirmationId, acknowledgeExtra: gate.preview.needsExtra };
}

/**
 * The user already agreed to the pending preview, so previewing again would only throw that consent away.
 * Returns the instruction to give the model instead of running preview_order, or null when previewing is fine.
 */
export function redundantPreviewAdvice(gate: GateState): string | null {
  if (!gate.preview || !gate.yes) return null;
  if (gate.preview.needsExtra && !gate.extraYes) {
    return `Do not preview again: the user already said yes to this preview. The total is Rs ${gate.preview.total}, which needs a separate confirmation. Ask ONE question that states the amount and wait for their reply.`;
  }
  return "Do not preview again: the user already agreed to this exact preview and nothing has changed. Call place_order now.";
}
