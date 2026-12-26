/**
 * Shows which Gemini model ids YOUR key can use, and (with --ping) checks that the models configured in
 * GEMINI_MODELS really answer, including a function call, which is what Genie depends on.
 *
 *   pnpm --filter @twiggy/api genie:models
 *   pnpm --filter @twiggy/api genie:models --ping
 *
 * Free-tier note: --ping sends one tiny request per configured model.
 */
import { ApiError, GoogleGenAI } from "@google/genai";

const key = process.env.GEMINI_API_KEY;
if (!key) {
  console.error("GEMINI_API_KEY is not set. Put it in the .env file at the repository root (see .env.example).");
  process.exit(1);
}
const ping = process.argv.includes("--ping");
const ai = new GoogleGenAI({ apiKey: key });

const usable: string[] = [];
for await (const m of await ai.models.list()) {
  const id = (m.name ?? "").replace(/^models\//, "");
  if (/^(gemini|gemma)/i.test(id) && m.supportedActions?.includes("generateContent")) usable.push(id);
}
usable.sort();

console.log(`Models your key can call with generateContent (${usable.length}):\n`);
const text = usable.filter((id) => !/(tts|image|live|audio|embedding|robotics|computer-use|veo|imagen|transcribe|native)/i.test(id));
for (const id of text) console.log(`  ${id}`);
console.log("\nPut your choices, best first, in .env, for example:");
console.log("  GEMINI_MODELS=gemini-3.5-flash-lite");
console.log("Many keys have only ONE model that answers reliably; use --ping and keep only the ones that say ok with a function call.");
console.log("Cross-check the free daily limits at https://aistudio.google.com/rate-limit (the Flash-Lite models had 500 requests/day).");

if (ping) {
  const configured = (process.env.GEMINI_MODELS ?? "gemini-3.5-flash-lite").split(",").map((s) => s.trim()).filter(Boolean);
  console.log(`\nPinging the configured models: ${configured.join(", ")}\n`);
  for (const model of configured) {
    const started = Date.now();
    try {
      const res = await ai.models.generateContent({
        model,
        contents: [{ role: "user", parts: [{ text: "What is in my cart? Use the tool." }] }],
        config: {
          systemInstruction: "You are a shopping assistant. Always use a tool when one fits.",
          tools: [{ functionDeclarations: [{ name: "view_cart", description: "Shows the cart.", parametersJsonSchema: { type: "object", properties: {} } }] }],
          // fail fast: no SDK retries (they can stall for minutes on a busy model) and a hard time limit (GEMINI_TIMEOUT_SECONDS, default 20)
          httpOptions: { retryOptions: { attempts: 1 } },
          abortSignal: AbortSignal.timeout(Number(process.env.GEMINI_TIMEOUT_SECONDS ?? 20) * 1000),
        },
      });
      const calls = res.functionCalls?.map((c) => c.name) ?? [];
      console.log(`  ok   ${model}  ${Date.now() - started} ms  function call: ${calls.length ? calls.join(", ") : "none (the model answered in text)"}`);
    } catch (err) {
      const took = `${Date.now() - started} ms`;
      if (err instanceof ApiError) {
        const hint = err.status === 429 ? " (rate limited or quota used up for this model)" : err.status === 404 ? " (this model id does not exist for your key)" : "";
        console.log(`  FAIL ${model}  ${took}  HTTP ${err.status}${hint}: ${err.message.slice(0, 200)}`);
      } else if (err instanceof Error && /timeout|abort/i.test(`${err.name} ${err.message}`)) {
        console.log(`  FAIL ${model}  ${took}  no answer in time (the model is overloaded or stuck; Genie will skip it and use the next one)`);
      } else {
        console.log(`  FAIL ${model}  ${took}  ${err instanceof Error ? err.message.slice(0, 220) : String(err)}`);
      }
    }
  }
}
