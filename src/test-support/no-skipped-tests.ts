import type { Reporter, TestModule, Vitest } from "vitest/node";

/**
 * Vitest reporter: a full run fails when a test was skipped or left as a todo. `describeDb` skips only without a database, and
 * `require-database.ts` stops such a run before it starts, so here every skip is a test someone switched off. `-t` skips
 * the tests it does not name, so a run with it is left alone.
 */
export default class NoSkippedTests implements Reporter {
  private byName = false;

  onInit(vitest: Vitest): void {
    this.byName = Boolean(vitest.config.testNamePattern);
  }

  onTestRunEnd(modules: readonly TestModule[]): void {
    if (this.byName) return;
    const skipped = modules.flatMap((file) => [...file.children.allTests("skipped")].map((test) => `  ${file.relativeModuleId} > ${test.fullName}`));
    if (skipped.length === 0) return;
    console.error(`\n${skipped.length} skipped or todo tests. Fix the test, or delete it with the reason in the commit:\n${skipped.join("\n")}`);
    process.exitCode = 1;
  }
}
