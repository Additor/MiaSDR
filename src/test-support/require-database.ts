/** Vitest global setup: a run that would skip the integration tests stops here, so it never looks green. */
export default function requireDatabase(): void {
  if (process.env.TEST_DATABASE_URL) return;
  throw new Error(
    "TEST_DATABASE_URL is not set, so every integration test would be skipped.\n" +
      "Run `pnpm verify` to start a throwaway Postgres and check everything, or `pnpm test:unit` for the tests that need no database.",
  );
}
