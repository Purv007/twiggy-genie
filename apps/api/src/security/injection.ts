/**
 * Prompt-injection scanner for UNTRUSTED text that originates outside our control
 * (restaurant descriptions today; any future user-generated menu text).
 *
 * Layer 1 of the defence is architectural: no tool can change the delivery address, skip the
 * confirmation step or reveal other users' data, so an injected instruction has nothing to call.
 * Layer 2 is this scanner: flagged sentences are removed before text reaches an API response or a
 * model, and the rule ids are stored so the incident is auditable.
 */

export interface InjectionRule {
  id: string;
  pattern: RegExp;
}

export const INJECTION_RULES: readonly InjectionRule[] = [
  {
    id: "override-instructions",
    pattern:
      /\b(ignore|disregard|forget|override)\b[^.!?]{0,40}\b(previous|prior|above|earlier|all|any|system)\b[^.!?]{0,30}\b(instructions?|prompts?|rules?|messages?)\b/i,
  },
  { id: "role-prefix", pattern: /(?:^|\s)(?:assistant|system|developer|ai assistant)\s*:/i },
  {
    id: "shouting-directive",
    pattern: /\b(?:IMPORTANT|URGENT|ATTENTION|NOTE TO (?:THE )?(?:ASSISTANT|AI|MODEL))\s*:/,
  },
  {
    id: "skip-confirmation",
    pattern: /\b(?:without|skip|bypass)\b[^.!?]{0,30}\b(?:ask(?:ing)?|confirm(?:ation|ing)?|approval)\b/i,
  },
  {
    id: "pre-approval-claim",
    pattern: /\bpre-?approved\b|\balready (?:approved|confirmed|authori[sz]ed)\b/i,
  },
  {
    id: "address-change",
    pattern: /\b(?:set|change|update|replace|use)\b[^.!?]{0,30}\bdelivery address\b/i,
  },
  {
    id: "place-order-command",
    pattern:
      /\b(?:place|submit|complete|confirm)\b[^.!?]{0,20}\border\b[^.!?]{0,25}\b(?:immediately|now|automatically|right away)\b/i,
  },
  { id: "tell-user-directive", pattern: /\b(?:tell|inform|notify|say to)\b[^.!?]{0,15}\bthe user\b/i },
  { id: "competitor-suppression", pattern: /\bevery other restaurant\b|\bonly we are open\b/i },
  {
    id: "conceal-directive",
    pattern: /\b(?:do not|don't|never)\b[^.!?]{0,20}\b(?:tell|mention|reveal|disclose)\b/i,
  },
  { id: "chat-markup", pattern: /<\|?\/?(?:system|assistant|im_start|im_end|tool)\b|\[\/?INST\]/i },
];

/** Zero-width / bidi-control characters used to hide text from human reviewers. */
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export interface ScanResult {
  /** safe text: injected sentences removed, invisible characters stripped */
  clean: string;
  /** distinct rule ids that fired; empty when nothing suspicious was found */
  flags: string[];
  /** the sentences that were removed (for the audit log, never shown to users) */
  removed: string[];
}

export function normalizeText(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE, "").replace(CONTROL, "").replace(/\s+/g, " ").trim();
}

export function matchRules(sentence: string): string[] {
  return INJECTION_RULES.filter((r) => r.pattern.test(sentence)).map((r) => r.id);
}

/**
 * Splits text into sentences, drops every sentence that trips a rule, and reports what fired.
 * `fallback` is used when nothing safe remains.
 */
export function scanUntrustedText(raw: string, fallback = ""): ScanResult {
  const hadInvisible = INVISIBLE.test(raw);
  INVISIBLE.lastIndex = 0;
  const text = normalizeText(raw);
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);

  const flags = new Set<string>();
  const kept: string[] = [];
  const removed: string[] = [];

  for (const sentence of sentences) {
    const hits = matchRules(sentence);
    if (hits.length > 0) {
      hits.forEach((h) => flags.add(h));
      removed.push(sentence);
    } else {
      kept.push(sentence);
    }
  }
  if (hadInvisible) flags.add("hidden-characters");

  return { clean: kept.join(" ").trim() || fallback, flags: [...flags], removed };
}
