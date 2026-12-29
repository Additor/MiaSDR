import type { FullResult, Reporter, Suite, TestStep } from "@playwright/test/reporter";

const asserts = (steps: TestStep[]): boolean => steps.some((step) => step.category === "expect" || asserts(step.steps));

/**
 * Playwright reporter: a run fails when a spec was skipped, or passed without one `expect`. Vitest has the same two rules
 * (`src/test-support/no-skipped-tests.ts` and vitest.config.ts). A failed setup leaves the rest unrun, and that run has
 * failed already.
 */
export default class CheckedRun implements Reporter {
  private suite: Suite | null = null;

  onBegin(_config: unknown, suite: Suite): void {
    this.suite = suite;
  }

  async onEnd(result: FullResult): Promise<{ status: FullResult["status"] } | undefined> {
    if (result.status !== "passed") return undefined;
    const tests = this.suite?.allTests() ?? [];
    const found = [
      { what: "skipped", way: "Fix the spec, or delete it with the reason in the commit", in: tests.filter((test) => test.outcome() === "skipped") },
      { what: "passed without an expect", way: "Assert what the person sees", in: tests.filter((test) => test.results.at(-1)?.status === "passed" && !asserts(test.results.at(-1)?.steps ?? [])) },
    ].filter((problem) => problem.in.length > 0);
    for (const problem of found) console.error(`\n${problem.in.length} specs ${problem.what}. ${problem.way}:\n${problem.in.map((test) => `  ${test.titlePath().filter(Boolean).join(" > ")}`).join("\n")}`);
    return found.length > 0 ? { status: "failed" } : undefined;
  }
}
