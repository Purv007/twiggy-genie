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
| 2 | Auth, Commerce API, order simulator, MCP server, guardrails | next |
| 3 | Genie agent, streaming chat, live cart | planned |
| 4 | Eval harness and results | planned |
| 5 | Web app polish, bonus features, deployment | planned |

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

Database integration tests run against a **disposable** Postgres (they wipe the `public` schema, so the
database name must contain `test`):

```bash
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/twiggy_test pnpm --filter @twiggy/api test
```

## Repository layout

```
apps/api/            Node + TypeScript API (Drizzle ORM, Postgres)
  drizzle/           SQL migrations (generated from src/db/schema.ts, plus one hand-written)
  src/db/            schema, client, migration runner, seed
  src/security/      prompt-injection scanner for untrusted text
packages/shared/     vocabulary, diet/allergen rules and dataset schemas shared by every package
data/                the organisers' dataset (JSON)
docs/ARCHITECTURE.md design, guardrails, dataset findings and decision log
```

## Security notes

- Secrets live only in `.env` (gitignored) and in the host's environment settings.
- Restaurant descriptions are treated as untrusted data: the raw text is kept for audit, only a sanitised
  version is ever served. See `docs/ARCHITECTURE.md`.
