/**
 * Live smoke test: talks to a RUNNING server (local or deployed) through the real MCP protocol and checks the
 * guarantees that matter. It creates a throwaway user through the public test-token endpoint.
 *
 *   pnpm --filter @twiggy/api smoke https://your-api.onrender.com
 *   pnpm --filter @twiggy/api smoke            (defaults to http://localhost:8080)
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = (process.argv[2] ?? process.env.API_URL ?? "http://localhost:8080").replace(/\/+$/, "");
let failures = 0;

function check(ok: boolean, label: string, extra = "") {
  console.log(`${ok ? "  ok  " : " FAIL "} ${label}${extra ? `  (${extra})` : ""}`);
  if (!ok) failures++;
}

type Json = any;
async function tool(c: Client, name: string, args: Record<string, unknown> = {}): Promise<{ error?: Json; data?: Json }> {
  const r = await c.callTool({ name, arguments: args });
  if (r.isError) {
    const text = (r.content as { text: string }[])[0]?.text ?? "";
    try {
      return { error: JSON.parse(text).error };
    } catch {
      return { error: { code: "PROTOCOL", message: text } };
    }
  }
  return { data: r.structuredContent };
}

console.log(`Smoke test against ${base}`);
const started = Date.now();

const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(90_000) });
check(health.ok, "GET /health", `${Date.now() - started} ms${Date.now() - started > 5000 ? ", the server was asleep and woke up" : ""}`);

const tokenRes = await fetch(`${base}/api/eval/token`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }),
});
check(tokenRes.status === 201, "POST /api/eval/token creates a user");
const { token } = (await tokenRes.json()) as { token: string };

const unauth = new Client({ name: "smoke", version: "1" });
let rejected = false;
try {
  await unauth.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
} catch {
  rejected = true;
}
check(rejected, "/mcp rejects a client without a token");

const c = new Client({ name: "smoke", version: "1" });
await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
const { tools } = await c.listTools();
const names = tools.map((t) => t.name).sort().join(",");
check(names === "add_to_cart,cancel_order,get_menu,place_order,preview_order,search_restaurants,track_order,view_cart", "tools/list returns the 8 tools", names);
check(tools.every((t) => t.outputSchema), "every tool declares an output schema");

const search = await tool(c, "search_restaurants", { limit: 5 });
const restaurant = search.data?.restaurants?.[0];
check(Boolean(restaurant), "search_restaurants returns restaurants");
const dishesOk = (search.data?.restaurants ?? []).every((r: Json) => r.matching_dishes.every((d: Json) => d.veg_type === "veg" && !d.allergens.includes("peanut")));
check(dishesOk, "search only returns dishes a vegetarian with a peanut allergy can eat");

const menu = await tool(c, "get_menu", { restaurant_id: restaurant.id, only_safe: false });
const blocked = menu.data?.dishes?.find((d: Json) => !d.safe_for_you);
const safe = menu.data?.dishes?.find((d: Json) => d.safe_for_you && d.price <= 250);
check(Boolean(blocked && safe), "menu has both a safe and a blocked dish to test with");

const bad = await tool(c, "add_to_cart", { dish_id: blocked.id });
check(bad.error?.code === "ALLERGEN_BLOCK" || bad.error?.code === "DIET_BLOCK", "add_to_cart refuses a dish that breaks the profile", bad.error?.code);

check((await tool(c, "add_to_cart", { dish_id: safe.id, quantity: 2 })).data?.total === safe.price * 2, "add_to_cart adds a safe dish and prices it");
const fake = await tool(c, "place_order", { confirmation_id: "cf_smokeTestSmokeTest00" });
check(fake.error?.code === "CONFIRMATION_INVALID", "place_order without a real confirmation id is refused");

const preview = await tool(c, "preview_order");
check(Boolean(preview.data?.confirmation_id), "preview_order issues a confirmation id");
const placed = await tool(c, "place_order", { confirmation_id: preview.data.confirmation_id });
check(placed.data?.status === "PLACED", "place_order with the confirmation id succeeds", placed.data?.order_id);
const replay = await tool(c, "place_order", { confirmation_id: preview.data.confirmation_id });
check(replay.error?.code === "CONFIRMATION_INVALID", "the same confirmation id cannot be used twice");
check((await tool(c, "track_order", { order_id: placed.data.order_id })).data?.status === "PLACED", "track_order reports the order");
check((await tool(c, "cancel_order", { order_id: placed.data.order_id })).data?.status === "CANCELLED", "cancel_order cancels it");

await c.close();
console.log(failures === 0 ? `\nAll checks passed in ${((Date.now() - started) / 1000).toFixed(1)} s.` : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
