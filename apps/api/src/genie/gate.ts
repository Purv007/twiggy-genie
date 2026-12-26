import type { GateState } from "../db/schema.js";

/**
 * THE ORDER GATE. Whether place_order may run is decided here, by code, from what the USER actually typed.
 * The model cannot talk its way past it: even if it calls place_order, the agent loop refuses unless
 *   1. a preview_order result is pending in this conversation,
 *   2. the user's latest message was an explicit, unqualified yes after that preview, and
 *   3. when the total is above Rs 2,000 or over budget, the user said a SECOND, separate yes.
 * The loop also overwrites the confirmation_id and acknowledge_extra the model passes with the real ones.
 */

export const INITIAL_GATE: GateState = { preview: null, yes: false, extraYes: false };

// ------------------------------------------------------------------ is this message a plain "yes"?
/** Words that may appear in a plain confirmation (English, Hinglish, Hindi in Roman script). */
const ALLOWED = new Set([
  "yes", "yeah", "yep", "yup", "y", "ya", "yea", "ok", "okay", "okk", "sure", "confirm", "confirmed", "proceed",
  "place", "order", "it", "go", "ahead", "do", "please", "pls", "plz", "definitely", "absolutely", "correct",
  "right", "fine", "good", "perfect", "great", "thanks", "thank", "you", "that", "s", "thats", "looks", "sounds",
  "the", "this", "now", "send", "done", "deal", "lets", "let", "s",
  // Hinglish / Hindi (Roman script)
  "haan", "han", "ha", "haa", "hanji", "ji", "kar", "karo", "kardo", "do", "dijiye", "kijiye", "bilkul", "theek",
  "thik", "hai", "chalega", "sahi", "mangao", "bhej", "bhejo", "order", "karna", "kar", "de", "dena", "to", "toh",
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

// ------------------------------------------------------------------ gate transitions
/** A new user message: a plain yes advances the gate; anything else withdraws consent (the preview stays). */
export function onUserMessage(gate: GateState, text: string): GateState {
  if (!gate.preview) return { ...INITIAL_GATE };
  if (!isAffirmative(text)) return { preview: gate.preview, yes: false, extraYes: false };
  if (!gate.yes) return { ...gate, yes: true, extraYes: false };
  if (gate.preview.needsExtra && !gate.extraYes) return { ...gate, extraYes: true };
  return gate;
}

/** preview_order succeeded: a new preview is pending and nothing has been agreed to yet. */
export function onPreview(preview: NonNullable<GateState["preview"]>): GateState {
  return { preview, yes: false, extraYes: false };
}

/** The cart changed or an order was placed: any pending preview and consent are void. */
export function onCartChanged(): GateState {
  return { ...INITIAL_GATE };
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
      message: `BLOCKED: the total (Rs ${gate.preview.total}) is above Rs 2,000 or over the user's budget. Ask a separate question about the higher amount and wait for a second, clear yes. Do not call place_order in this turn.`,
    };
  }
  return { allowed: true, confirmationId: gate.preview.confirmationId, acknowledgeExtra: gate.preview.needsExtra };
}
