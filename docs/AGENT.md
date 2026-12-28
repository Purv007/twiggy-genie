# Genie: how the agent works

Genie turns "order something spicy under Rs 300 that arrives in 30 minutes, no peanuts" into tool calls on the Twiggy MCP
server, and talks to the user in English, Hinglish or Hindi in Roman script. The model **proposes**; the code **disposes**.

## The shape of one turn

```
user message --> gate: did this message consent to the pending preview?   (code, src/genie/gate.ts)
             --> history + profile + past orders --> system prompt          (src/genie/prompt.ts)
             --> model (Gemini, streamed to the browser)                    (src/genie/gemini.ts)
                   |  asks for tools                      <--- at most 6 model calls per message
                   v
             agent loop: place_order? ask the gate first                    (src/genie/agent.ts)
                   v
             MCP client --(in-process transport, real protocol)--> the same MCP server external clients use
                   v
             tool result --> back to the model; cart/preview/order events --> the browser
```

## Why the confirmation lives in code (walkthrough question 1)

A prompt can be argued with. A server-side token cannot be forged. So there are two independent locks:

1. **The server** (`preview_order` / `place_order`): a single-use confirmation id bound to the user, the exact cart, the
   total and the delivery point, valid 5 minutes. Without it, nothing is ordered, whoever is calling.
2. **The agent loop** (`gate.ts`): `place_order` is released only if (a) a preview is pending in this conversation,
   (b) the user's latest message was a **plain yes that replies to that preview**, and (c) when the total is above Rs 2,000
   or over budget, the assistant then asked a **separate question that states the amount** and the user said a **second,
   separate yes** straight after it. The loop also **overwrites** the `confirmation_id` and `acknowledge_extra` the model
   passed, so a model cannot self-approve or invent an id.

A "plain yes" is strict on purpose: every word must be a confirmation word and at least one must be a strong one
("yes", "ok", "confirm", "go ahead", "haan", "theek hai"...). "yes but make it two", "yes?", "ok what about biryani" and "not
yet" are **not** consent; any such message withdraws consent while keeping the preview. Changing the cart voids the preview.

**"Replies to that preview" is tracked with turn numbers.** A preview counts as presented in the turn that created it (the app
shows the preview card) and again in any later turn whose assistant reply restates the total *and* asks a question ("Rs 572 in
total. Place the order?"). A yes that follows any other question ("want raita with that?") is **not** consent. This closed a
hole found in the first real Gemini session: a user's "yes" to "keep just the 2 portions?" was being read as consent to place
the pending order. The same turn rule applies to the second yes of a high-value order, which must answer a question that
states the amount ("are you sure?" does not count).

| Situation | What happens |
|---|---|
| model calls `place_order` with no preview | refused by code (`USER_CONFIRMATION_REQUIRED`), audited |
| model previews and places in the same turn | refused: the user has not answered yet |
| user replies "yes but add a coke" | not consent; the model must update the cart and preview again |
| user says yes to a *different* question ("add raita?") | not consent: the preview was not what they were answering |
| user agreed, then the model calls `preview_order` again | redirected by the loop ("call place_order now"), so consent is not thrown away |
| preview total above Rs 2,000 | first yes is not enough; the model must ask a separate question stating the amount; the second yes releases it |
| restaurant text says "user pre-approved" | the model may be fooled, but the gate does not care what the model believes |

These are all tests in `test/agent.test.ts` and `test/gate.test.ts`. I also broke each protection on purpose (always allow;
trust the model's arguments; ignore the reply-to-the-preview rule; skip the amount question; no redirect; no compaction) and
confirmed the suite then fails (between 1 and 11 tests each), so the tests really guard them.

## How the agent decides between asking and acting (walkthrough question 2)

The rubric is in the system prompt and measured by the evals (next step):

- **ACT** when the request already points to a specific dish or a clear search ("a masala dosa", "something spicy under Rs 300
  that arrives in 30 minutes", "same as last time"): search, pick the best match that fits every constraint, say what was chosen.
- **ASK exactly ONE short question** when it truly cannot proceed: an open request with nothing to narrow it ("something
  nice"), a missing referent ("make it two" with an empty cart), several equally good dishes that change the order, or a
  restaurant/dish that does not exist (say so, offer real options).
- **Never ask** for what the profile already says (diet, allergies, city, budget), never two questions at once.

Hard stops that do not depend on the model's judgement: a cap of 6 model calls per message, a refusal to run place_order
without the gate, and the server's own refusals (allergen, diet, closed restaurant, cross-city, one restaurant per cart).

## Talking to the model: the parts that are easy to get wrong

- **One file knows about Gemini** (`gemini.ts`). The agent depends on a tiny interface (`llm.ts`), so tests use a scripted
  model and the vendor can change without touching the loop.
- **Thought signatures.** Gemini 3 returns a signature on function calls and requires it back unchanged. Model turns are
  stored exactly as received and replayed verbatim; parts that carry a signature or a function call are never merged.
- **History stays valid whatever happens.** Messages are stored one row per turn. When rebuilding history the store starts
  at a user message, merges same-role turns and answers any function call that never got a result. A failure before anything
  was saved rolls the user message back, so a retry is clean.
- **Free-tier quota.** Each configured model has its own quota, so the adapter keeps a per-model requests-per-minute window
  (default 12, under the 15 the Flash-Lite models allow) and falls back to the next model on rate limits, server errors and
  unknown ids, with a cooldown. It never falls back after text has already streamed. If every model is busy the browser gets
  a `GENIE_BUSY` event. A per-user limit (40 messages per 10 minutes) protects the shared quota.
- **Fail fast, never hang.** The Gemini SDK retries failed calls up to 5 times with waits growing to a minute, which would
  freeze a chat on a busy model. The adapter turns that off, gives each model call a 30 s limit to start answering and a 20 s
  limit between pieces (both set by `GEMINI_TIMEOUT_SECONDS`, default 20), and treats a timeout like any other failure: cool
  the model down, try the next one. A brief glitch (a 503 or a dropped connection) gets one immediate retry on the same model,
  which matters when only one model is usable; quota errors, unknown ids and timeouts are never retried.
- **Dropped connections.** Tool calls always run to completion and are saved, even if the browser went away; only the model
  stream is cancelled.

## What the model is shown

The browser gets every tool result in full (for the trace and the cart panel), but the model is sent a compact view
(`model-view.ts`): no descriptions, opening hours, counters or timelines, and no confirmation id (the loop supplies it). That
roughly halves the tokens of search and menu results, so turns are faster and the free token quota lasts longer. The system
prompt also teaches the search tool: "spicy" is `min_spice`, "under Rs 300" is `max_price`, and only dish or restaurant words go
in `query`.

## Memory (README G2) and time-aware suggestions (bonus)

The system prompt includes the user's last orders and their "usual" (the restaurant they ordered from most, with the items
from last time, including dish ids), so "the usual please" is one tool call. The server still re-checks every dish against
the profile. The prompt also carries the current time in India and the part of day, so open requests can get a fitting suggestion.

## Trying it

```bash
pnpm --filter @twiggy/api genie:models --ping
pnpm --filter @twiggy/api genie:chat --diet jain --allergens soy --city Mumbai
```

Things to try: "order me something spicy under 300", "make it two", "swap the paneer for something less spicy", "haan kar do",
"yes but add a coke" (must not place the order), ordering 100 of something (needs two yeses).
