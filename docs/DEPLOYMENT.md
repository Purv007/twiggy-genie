# Deployment (all on free tiers)

| Piece | Where | Notes |
|---|---|---|
| API + MCP server | Render, free web service, Docker | sleeps after ~15 min idle; first request after sleep takes about a minute |
| Database | Neon, free Postgres | already created; the API connects through the **pooled** URL |
| Web app | Vercel, free | added in a later step |
| Keep-warm | GitHub Actions + an external pinger | see below |

The same Dockerfile runs on any host that builds Dockerfiles.

## 1. Create the Render service

1. Render dashboard, **New**, **Web Service**, connect the GitHub repo `twiggy-genie`.
2. **Language / Runtime:** Docker. **Dockerfile path:** `./Dockerfile` (the repo root is the build context).
3. **Region:** Frankfurt (the same as the Neon database). **Instance type:** Free.
4. **Health check path:** `/health`.
5. **Environment variables** (Render encrypts them; never put these in the repo):

| Name | Value |
|---|---|
| `DATABASE_URL` | the Neon **pooled** connection string (host contains `-pooler`) |
| `CORS_ORIGINS` | `http://localhost:5173` for now; add the Vercel URL later, comma separated |
| `SIM_TIME_SCALE` | `6` |
| `GEMINI_API_KEY` | your Google AI Studio key (free tier, billing off). Without it Genie answers 503 and everything else still works |
| `GEMINI_MODELS` | `gemini-3.5-flash-lite` (one model that passed `pnpm --filter @twiggy/api genie:models --ping`; add a second, comma separated, only after it passes too) |
| `GEMINI_TIMEOUT_SECONDS` | `20` |
| `GEMINI_RPM` | `12` |

   `PORT` is set by Render; the server reads it automatically.
6. Create the service and wait for the first deploy to finish (a few minutes).

Database migrations are **not** run by the server. You run `pnpm db:migrate` from your machine (the apply-step script
does it), and the same Neon database serves local development and the deployed API.

## 2. Verify the deployment

```bash
curl https://<your-service>.onrender.com/health
pnpm --filter @twiggy/api smoke https://<your-service>.onrender.com
```

All 16 checks should pass. Then connect MCP Inspector (see README) as a real client.

To check Genie on the deployed server, get a token (`POST /api/eval/token`) and stream a chat:

```bash
curl -N -X POST https://<your-service>.onrender.com/api/genie/chat \
  -H "Authorization: Bearer <token>" -H "content-type: application/json" \
  -d '{"message":"show me something vegetarian under 250"}'
```

You should see `event: conversation`, `event: text`, `event: tool_call` ... `event: done`. An `event: error` with `GENIE_BUSY` means no model
answered: check `GEMINI_API_KEY` and `GEMINI_MODELS` in the Render environment and the Render logs (every failed model is logged with the reason).

## 3. Keep it from sleeping

The organisers' hidden tests and company reviewers open the link at times you cannot predict, and a cold start of about
a minute can make an MCP client time out. Use two independent pingers:

1. **GitHub Actions** (already in `.github/workflows/keepalive.yml`): repository **Settings, Secrets and variables, Actions,
   Variables, New repository variable**, name `API_URL`, value `https://<your-service>.onrender.com` (no trailing slash).
   It then pings `/health` every 10 minutes. Scheduled runs can be delayed, which is why there is a second pinger.
2. **An external cron service** such as cron-job.org: a free job that requests the same `/health` URL every 10 minutes.
   Check the service's current free limits before relying on it.

`/health` never touches the database, so these pings do not keep Neon awake and do not use up its compute allowance.
Render's free instances have a monthly allowance of 750 hours, enough for one service running all month.

## 4. If something fails

- **Build fails:** read the Render build log. The most likely cause is a lockfile that is out of date; run `pnpm install`
  locally and commit `pnpm-lock.yaml`.
- **Boots but `/ready` fails:** `DATABASE_URL` is wrong or not the pooled string. Re-copy it from the Neon dashboard.
- **MCP client connects locally but not in production:** confirm the URL ends in `/mcp` and the token is sent as
  `Authorization: Bearer <token>`.
- **Out of memory restarts:** `NODE_OPTIONS=--max-old-space-size=384` is already set in the Dockerfile. Idle memory is
  about 160 MB.
