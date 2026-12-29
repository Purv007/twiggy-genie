import { describeDbHost, loadEnv } from "../config/env.js";
import { createDb, createPool } from "./client.js";
import { runMigrations } from "./migrations.js";
import { describeError, withDbRetry } from "./retry.js";

// Migrations prefer the DIRECT (non-pooled) Neon URL; fall back to the pooled one.
const env = loadEnv();
const url = env.DATABASE_URL_DIRECT ?? env.DATABASE_URL;
const pool = createPool(url);

try {
  console.log(`Applying migrations to ${describeDbHost(url)} ...`);
  // a database that was asleep can refuse the first connection; migrations are idempotent, so retrying is safe
  await withDbRetry(() => runMigrations(createDb(pool)), {
    onRetry: (n, err) => console.log(`  connection problem, the database may be waking up (${describeError(err)}). Retrying (${n})...`),
  });
  console.log("Migrations up to date.");
} catch (err) {
  console.error("Migration failed:", describeError(err));
  process.exitCode = 1;
} finally {
  await pool.end();
}
