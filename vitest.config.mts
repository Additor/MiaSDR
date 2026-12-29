import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * `pnpm test` needs TEST_DATABASE_URL and fails without it. `pnpm test:unit` (`--mode unit`) runs without a database and
 * skips the integration tests, so a green unit run says nothing about them.
 */
export default defineConfig(({ mode }) => ({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    // Every name a test file could take, so none sits in the tree unrun.
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    // A test that is left out or checks nothing looks green: `.only` and a test without an `expect` fail, and so does a skip.
    allowOnly: false,
    expect: { requireAssertions: true },
    reporters: mode === "unit" ? ["default"] : ["default", "./src/test-support/no-skipped-tests.ts"],
    globalSetup: mode === "unit" ? [] : ["src/test-support/require-database.ts"],
    // Integration tests share one database; run files one at a time.
    fileParallelism: false,
    // An integration test makes hundreds of round trips. On a laptop's Docker Postgres some take longer than the default 5 s.
    testTimeout: 30_000,
    // The first import of a route loads the whole app, and `pnpm verify` runs six shards beside lint and tsc.
    hookTimeout: 60_000,
    exclude: ["node_modules", "reference", ".next"],
  },
}));
