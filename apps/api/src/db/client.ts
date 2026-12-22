import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export function createPool(connectionString: string): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    // Neon suspends idle computes; do not hold connections open for long.
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
  });
  // A suspended compute drops idle connections. Without a listener this would crash the process.
  pool.on("error", (err) => console.error("[db] idle client error:", err.message));
  return pool;
}

export function createDb(pool: pg.Pool) {
  return drizzle(pool, { schema, casing: "snake_case" });
}

export type Db = ReturnType<typeof createDb>;
export { schema };
