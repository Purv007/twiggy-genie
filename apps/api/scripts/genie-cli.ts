/**
 * Talk to Genie in the terminal, using the real Gemini models and your database. It creates a fresh test user
 * (like POST /api/eval/token) with the profile you choose, so you can try diets, allergies and budgets quickly.
 *
 *   pnpm --filter @twiggy/api genie:chat
 *   pnpm --filter @twiggy/api genie:chat --diet veg --allergens peanut --city Pune --budget 400
 *
 * Type "exit" to quit. Everything you do (carts, orders) is real data in the database that DATABASE_URL points to.
 */
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { loadEnv } from "../src/config/env.js";
import { createDb, createPool } from "../src/db/client.js";
import { runGenieTurn, type GenieEvent } from "../src/genie/agent.js";
import { GeminiLlm } from "../src/genie/gemini.js";
import { createEvalUser } from "../src/services/auth.js";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    diet: { type: "string", default: "nonveg" },
    allergens: { type: "string", default: "" },
    city: { type: "string", default: "Bengaluru" },
    budget: { type: "string", default: "500" },
  },
});

const env = loadEnv();
if (!env.GEMINI_API_KEY) {
  console.error("GEMINI_API_KEY is not set in .env. Create a key at https://aistudio.google.com/apikey (keep billing off).");
  process.exit(1);
}

const c = process.stdout.isTTY ? { dim: "\x1b[2m", bold: "\x1b[1m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m", off: "\x1b[0m" } : { dim: "", bold: "", red: "", green: "", yellow: "", cyan: "", off: "" };

const pool = createPool(env.DATABASE_URL);
const db = createDb(pool);
const models = env.GEMINI_MODELS.split(",").map((m) => m.trim()).filter(Boolean);
const llm = new GeminiLlm({ apiKey: env.GEMINI_API_KEY, models, requestsPerMinute: env.GEMINI_RPM, firstChunkTimeoutMs: env.GEMINI_TIMEOUT_SECONDS * 1000, idleTimeoutMs: env.GEMINI_TIMEOUT_SECONDS * 1000, thinkingLevel: env.GENIE_THINKING_LEVEL });

const allergens = (values.allergens ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const user = await createEvalUser(db, { diet: values.diet!, allergens, city: values.city!, budget: Number(values.budget) });
console.log(`${c.bold}Genie${c.off}  profile: ${values.diet}, allergies: ${allergens.join(", ") || "none"}, ${values.city}, budget Rs ${values.budget}`);
console.log(`${c.dim}models: ${models.join(" > ")}   (type "exit" to quit)${c.off}\n`);

let conversationId: string | undefined;
let atLineStart = true;
let answerOpen = false; // true while one assistant answer is being printed

function show(e: GenieEvent) {
  switch (e.type) {
    case "conversation":
      conversationId = e.id;
      break;
    case "text":
      if (!answerOpen) {
        process.stdout.write(`${c.cyan}genie>${c.off} `);
        answerOpen = true;
      }
      process.stdout.write(e.delta);
      atLineStart = e.delta.endsWith("\n");
      break;
    case "tool_call":
      answerOpen = false;
      if (!atLineStart) process.stdout.write("\n");
      console.log(`${c.dim}  -> ${e.name}(${JSON.stringify(e.args)})${c.off}`);
      atLineStart = true;
      break;
    case "tool_result":
      answerOpen = false;
      console.log(`${e.blocked ? c.yellow + "  !! BLOCKED by the gate: " : e.ok ? c.dim + "  <- " : c.red + "  <- error: "}${e.summary}${c.off}`);
      break;
    case "preview": {
      const p = e.preview as any;
      console.log(`${c.green}  [preview] ${p.restaurant.name}: ${p.items.map((i: any) => `${i.quantity} x ${i.name}`).join(", ")} | Rs ${p.total} | ${p.eta_minutes} min${p.requires_extra_acknowledgement ? " | needs extra confirmation" : ""}${c.off}`);
      break;
    }
    case "order": {
      const o = e.order as any;
      console.log(`${c.green}  [order] ${o.order_id} ${o.status}, ${o.eta_minutes_remaining} min left${c.off}`);
      break;
    }
    case "error":
      console.log(`${c.red}\n  [${e.code}] ${e.message}${c.off}`);
      break;
    case "done":
      answerOpen = false;
      if (!atLineStart) process.stdout.write("\n");
      console.log(`${c.dim}  (${e.metrics.steps} model call(s), ${e.metrics.tool_calls} tool call(s), ${e.metrics.blocked_attempts} blocked, ${e.metrics.latency_ms} ms, ${e.metrics.prompt_tokens} in + ${e.metrics.output_tokens} out${e.metrics.thought_tokens ? ` + ${e.metrics.thought_tokens} thinking` : ""} tokens, ${[...new Set(e.metrics.models)].join("/")})${c.off}\n`);
      atLineStart = true;
      break;
  }
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
try {
  for (;;) {
    const line = (await rl.question(`${c.bold}you>${c.off} `)).trim();
    if (!line) continue;
    if (/^(exit|quit)$/i.test(line)) break;
    try {
      await runGenieTurn({ db, llm, sim: { timeScale: env.SIM_TIME_SCALE } }, { userId: user.user_id, conversationId, message: line }, show);
    } catch (err) {
      console.log(`${c.red}  ${err instanceof Error ? err.message : err}${c.off}\n`);
    }
  }
} catch {
  /* Ctrl-D closes the prompt */
} finally {
  rl.close();
  await pool.end();
}
