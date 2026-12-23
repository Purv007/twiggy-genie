# Twiggy Genie

Order food from any AI assistant over **MCP**. Built solo for India AI Open, Round 2 (AI Engineer, Build).

Three pieces:

1. **Twiggy Commerce API**: restaurants, menus, carts, orders and an order-status simulator.
2. **Twiggy MCP server**: remote (Streamable HTTP, bearer token per user) exposing `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
3. **Genie**: Twiggy's own web agent, using the same MCP tools.

> Live demo, MCP endpoint and test-token instructions will be added here once deployed.

## Status

| Step | What | State |
|---|---|---|
| 1 | Monorepo, Postgres schema + migrations, dataset seed, injection scanner | done |
| 2 | Auth, Commerce API, cart and order flow, order simulator, guardrails in code | done |
| 3 | MCP server (`/mcp`), conformance tests, first deploy to Render | next |
| 4 | Genie agent, streaming chat, live cart | planned |
| 5 | Eval harness and results | planned |
| 6 | Web app polish, bonus features | planned |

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
