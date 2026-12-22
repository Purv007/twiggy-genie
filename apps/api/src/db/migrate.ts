import { describeDbHost, loadEnv } from "../config/env.js";
import { createDb, createPool } from "./client.js";
import { runMigrations } from "./migrations.js";

// Migrations prefer the DIRECT (non-pooled) Neon URL; fall back to the pooled one.
const env = loadEnv();
const url = env.DATABASE_URL_DIRECT ?? env.DATABASE_URL;
const pool = createPool(url);

try {
  console.log(`Applying migrations to ${describeDbHost(url)} ...`);
  await runMigrations(createDb(pool));
  console.log("Migrations up to date.");
} catch (err) {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
