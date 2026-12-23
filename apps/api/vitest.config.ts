import { defineConfig } from "vitest/config";

export default defineConfig({
  // test files share one disposable database, so run them one after another
  test: { fileParallelism: false, include: ["test/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 60_000 },
});
