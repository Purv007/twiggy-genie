import { describeDbHost, loadEnv } from "./config/env.js";
import { createDb, createPool } from "./db/client.js";
import { createApp } from "./http/app.js";

const env = loadEnv();
const pool = createPool(env.DATABASE_URL);
const db = createDb(pool);

const app = createApp(db, {
  corsOrigins: env.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean),
  sim: { timeScale: env.SIM_TIME_SCALE },
});

const server = app.listen(env.PORT, () => {
  console.log(`Twiggy API listening on :${env.PORT} (db ${describeDbHost(env.DATABASE_URL)}, sim x${env.SIM_TIME_SCALE})`);
});

// Render sends SIGTERM on every deploy: finish in-flight requests, then close the pool.
const shutdown = (signal: string) => {
  console.log(`${signal} received, shutting down`);
  server.close(() => void pool.end().then(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
