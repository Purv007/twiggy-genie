import { defineConfig } from "tsup";

/**
 * Production bundle: everything (including workspace packages and node_modules) is inlined into
 * dist/server.js and dist/migrate.js, so the runtime image needs only Node and the SQL migrations.
 */
export default defineConfig({
  entry: { server: "src/server.ts", migrate: "src/db/migrate.ts" },
  format: "esm",
  platform: "node",
  target: "node22",
  clean: true,
  sourcemap: true,
  noExternal: [/.*/],
  external: ["pg-native"], // optional native driver that `pg` probes for and falls back from
  // some bundled CommonJS dependencies (express, pg) call require(): give them one
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
});
