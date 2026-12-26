# Twiggy Genie

Order food from any AI assistant over **MCP**. Built solo for India AI Open, Round 2 (AI Engineer, Build).

Three pieces:

1. **Twiggy Commerce API**: restaurants, menus, carts, orders and an order-status simulator.
2. **Twiggy MCP server**: remote (Streamable HTTP, bearer token per user) exposing `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
3. **Genie**: Twiggy's own web agent, using the same MCP tools.

> **Live API and MCP endpoint:** _to be filled in after the first deploy_ (see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)).

## Status

| Step | What | State |
|---|---|---|
| 1 | Monorepo, Postgres schema + migrations, dataset seed, injection scanner | done |
| 2 | Auth, Commerce API, cart and order flow, order simulator, guardrails in code | done |
| 3 | MCP server (`/mcp`), conformance tests, production bundle, Dockerfile, deploy guide | built; deploy is the next action ([docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)) |
| 4 | Genie agent (streaming chat over the MCP tools), conversations, live order tracking, terminal chat | built; needs your Gemini key to try ([docs/AGENT.md](docs/AGENT.md)) |
| 5 | Eval harness and results | next |
| 6 | Web app (chat, live cart, tracker), bonus features | planned |

## Quick start

Requires Node 22+ and [pnpm](https://pnpm.io) 9.

```bash
pnpm install
cp .env.example .env        # PowerShell: Copy-Item .env.example .env
# edit .env: set DATABASE_URL (Neon pooled) and, ideally, DATABASE_URL_DIRECT (Neon direct)

pnpm db:migrate             # applies apps/api/drizzle/*.sql
pnpm db:seed                # loads 120 restaurants and 3,000 dishes (safe to re-run)
pnpm test                   # unit tests, no database needed
pnpm typecheck
```

Run the API locally (needs `.env`, and the database migrated and seeded):

```bash
pnpm --filter @twiggy/api dev      # http://localhost:8080  (GET /health, GET /ready)
```

Get a test token (this is the contract the organisers' tests use) and try it:

```bash
curl -s -X POST localhost:8080/api/eval/token -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"twg_e_...","expires_at":"..."}   use it as: Authorization: Bearer <token>

curl -s "localhost:8080/api/restaurants?query=dosa&max_eta_minutes=45" -H "Authorization: Bearer <token>"
```

Database integration tests run against a **disposable** Postgres (they wipe the `public` schema, so the
database name must contain `test`):

```bash
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/twiggy_test pnpm --filter @twiggy/api test
```

## MCP server

Remote MCP over **Streamable HTTP** at `POST /mcp`, authenticated per user with `Authorization: Bearer <token>`.
It is stateless (no session to lose when a free host sleeps) and answers with plain JSON.

**Get a test token** (this is the endpoint the organisers' tests use). It creates a fresh isolated user with exactly this profile:

```bash
curl -s -X POST https://<host>/api/eval/token -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"twg_e_...","expires_at":"..."}   (valid 7 days)
```

Or sign up in the web app and create a long-lived MCP token under Connect (`POST /api/tokens`, shown once, revocable).

| Tool | What it does |
|---|---|
| `search_restaurants` | find restaurants and dishes; the user's diet and allergies are always applied |
| `get_menu` | one restaurant's menu with ids, prices, allergens and ETA |
| `add_to_cart` | add, set (`mode: "set"` for "make it two") or remove a dish |
| `view_cart` | items, total, ETA, address, warnings |
| `preview_order` | re-checks everything, returns what will be ordered and a single-use `confirmation_id` (5 minutes) |
| `place_order` | needs that `confirmation_id`; never succeeds without a valid, unexpired, unused one |
| `track_order` | status, minutes remaining, timeline |
| `cancel_order` | possible until the restaurant starts preparing |

Every tool has a typed input schema **and** output schema. Errors come back as tool errors with a stable `code`, a `hint`
telling the model what to do next, and structured `details` such as safe alternatives.

**Connect a client** (check each client's current docs if a field name has changed):

- **MCP Inspector:** `npx @modelcontextprotocol/inspector`, choose transport *Streamable HTTP*, URL `https://<host>/mcp`,
  add the header `Authorization: Bearer <token>`.
- **Cursor** (`~/.cursor/mcp.json`):
  `{"mcpServers":{"twiggy":{"url":"https://<host>/mcp","headers":{"Authorization":"Bearer <token>"}}}}`
- **Claude Desktop** (via the `mcp-remote` bridge, in `claude_desktop_config.json`):
  `{"mcpServers":{"twiggy":{"command":"npx","args":["-y","mcp-remote","https://<host>/mcp","--header","Authorization:${AUTH}"],"env":{"AUTH":"Bearer <token>"}}}}`

**Check a running server from the command line** (works locally and against the deployed URL):

```bash
pnpm --filter @twiggy/api smoke https://<host>
```

It connects with the real MCP client, runs the whole order flow, and verifies the guardrails (16 checks).

## Genie (the agent)

Genie is Twiggy's own assistant. It is an MCP **client of the same server** above (over an in-process transport), so it can only
do what the eight published tools allow, and every guardrail applies to it. On top of that, the **order gate is enforced in
code**: `place_order` only runs after the preview was shown *and* the user typed a plain yes, with arguments the code supplies.
See [docs/AGENT.md](docs/AGENT.md).

Try it in your terminal (real Gemini, your database; creates a fresh test user):

```bash
pnpm --filter @twiggy/api genie:models --ping      # which model ids your key can use, and a live check (one request per model)
pnpm --filter @twiggy/api genie:chat --diet veg --allergens peanut --city Pune --budget 400
```

Over HTTP (bearer token as above):

| Endpoint | Purpose |
|---|---|
| `POST /api/genie/chat` `{message, conversation_id?}` | streamed answer as server-sent events |
| `GET /api/genie/conversations`, `GET /api/genie/conversations/:id`, `DELETE ...` | list, replay (with tool-call summaries), delete |
| `GET /api/orders/:id/events` (or `latest`) | live order tracking: `status` on each stage, `tick` every ~15 s, then `end` |

Chat events: `conversation`, `text` (delta), `tool_call`, `tool_result` (`ok`, `blocked`, `summary`), `cart`, `preview`,
`order`, `error`, `done` (with steps, tool calls, blocked attempts, latency, tokens).

## REST API (all under `/api`, bearer token unless noted)

| Area | Endpoints |
|---|---|
| Accounts | `POST /auth/signup`, `POST /auth/login`, `POST /auth/logout`, `GET /me`, `PATCH /me/profile`, `GET /cities` (public) |
| Tokens | `GET/POST /tokens`, `DELETE /tokens/:id` (MCP tokens, created from a logged-in session) |
| Test token | `POST /eval/token` (public, rate limited) |
| Catalogue | `GET /restaurants` (filters below), `GET /restaurants/:id/menu` |
| Cart | `GET /cart`, `POST /cart/items`, `DELETE /cart/items/:dishId`, `DELETE /cart` |
| Orders | `POST /orders/preview`, `POST /orders`, `GET /orders`, `GET /orders/:id` (or `latest`), `POST /orders/:id/cancel` |
| Audit | `GET /guardrail-events` |

Search filters: `query`, `cuisine`, `veg_only`, `max_price`, `min_rating`, `max_eta_minutes`, `min_spice`, `max_spice`,
`include_closed`, `sort_by`, `limit`. The user's own diet and allergies are always applied on top.

Errors are always `{"error": {"code", "message", "hint", "details"}}`; the `hint` tells an AI client what to do next.

## Repository layout

```
apps/api/            Node + TypeScript API (Drizzle ORM, Postgres)
  drizzle/           SQL migrations (generated from src/db/schema.ts, plus one hand-written)
  src/db/            schema, client, migration runner, seed
  src/services/      business logic shared by REST and (next) MCP: auth, catalog, cart, quote, orders, simulator, guardrails
  src/http/          Express app, routes, middleware
  src/security/      prompt-injection scanner for untrusted text
packages/shared/     vocabulary, diet/allergen rules and dataset schemas shared by every package
data/                the organisers' dataset (JSON)
docs/ARCHITECTURE.md design, guardrails, dataset findings and decision log
```

## Security notes

- Secrets live only in `.env` (gitignored) and in the host's environment settings.
- Restaurant descriptions are treated as untrusted data: the raw text is kept for audit, only a sanitised
  version is ever served. See `docs/ARCHITECTURE.md`.
