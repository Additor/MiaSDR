import path from "node:path";
import { readdirSync, statSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { disk, parseSource, resolveSource, walk } from "./source-ast";

/**
 * Every value a module exports is used by the product: in another module that is no test, or in its own. Code that only its
 * tests call looks alive, so the next change copies it or keeps it working for nobody.
 */

const ROOT = path.resolve(__dirname, "../..");

/** Exports a framework or a tool reads by name. */
const FRAMEWORK_FILES = /^src\/app\/.*\/(page|layout|route|loading|error|not-found|template|default|global-error|icon|manifest|robots|sitemap)\.tsx?$|^src\/app\/(page|layout|route|error|not-found|global-error|icon|manifest|robots|sitemap)\.tsx?$|^src\/(proxy|instrumentation|instrumentation-client)\.ts$/;
/** Not product code: test helpers, and the shadcn kit, whose files arrive whole. */
const OUTSIDE = /^src\/(test-support|architecture|components\/ui)\/|\.test\.tsx?$|\/__tests__\/|-test-kit\.ts$|\.fixtures\.ts$/;

/** Exports only a test reads, each with what the test holds them to. Shrink only: a rule the product can call gets called. */
const HELD_BY_TESTS: Record<string, string> = {
  "src/app/(app)/campaigns/[id]/_lib/after-reply-form.ts#FIXED_STOPS_LINE_COVERS": "The rules the sentence beside it names; the test compares them with FIXED_STOP_RULES.",
  "src/app/(app)/leads/_lib/bulk-actions.ts#MAX_VISIBLE_CONTROLS": "The limit the test holds every state of the bar to.",
  "src/contexts/ai/domain/call-budget.ts#WORST_CASE_CALL_MS": "The sum the test compares with the job lease.",
  "src/contexts/conversations/actions/domain/action-queue.ts#isInQueue": "The rule work-queue-read.ts writes as SQL; the integration test compares the two over every state.",
  "src/contexts/conversations/actions/domain/action-queue.ts#pickReviewOf": "As isInQueue.",
  "src/contexts/conversations/actions/domain/action-queue.ts#waitingSince": "As isInQueue.",
  "src/contexts/conversations/domain/send-attempt-status.ts#ATTEMPT_FINAL": "The statuses a database trigger closes; the test tries to leave each one.",
  "src/contexts/outreach/domain/send-status.ts#SEND_FINAL": "As ATTEMPT_FINAL.",
  "src/platform/db/schema-audit.ts#auditSchema": "The audit of the migrated schema, which runs as a test.",
  "src/platform/jobs/kick.ts#resetKickForTests": "Clears the process-wide kick state between tests.",
};

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(path.join(ROOT, dir))) {
    const file = `${dir}/${name}`;
    if (statSync(path.join(ROOT, file)).isDirectory()) files(file, out);
    else if (/\.(tsx?|mts|mjs)$/.test(name)) out.push(file);
  }
  return out;
}

/** What one module takes from others, as `file#name`, or `file#*` where it takes a module whole. */
function usesOf(file: string, source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const add = (specifier: ts.Expression | undefined, name: string) => {
    const target = specifier && ts.isStringLiteralLike(specifier) ? resolveSource(file, specifier.text, disk) : null;
    if (target) names.add(`${target}#${name}`);
  };
  walk(source, (node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause?.name) add(node.moduleSpecifier, "default");
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) add(node.moduleSpecifier, "*");
      else if (bindings) for (const e of bindings.elements) add(node.moduleSpecifier, (e.propertyName ?? e.name).text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      if (node.exportClause && ts.isNamedExports(node.exportClause)) for (const e of node.exportClause.elements) add(node.moduleSpecifier, (e.propertyName ?? e.name).text);
      else add(node.moduleSpecifier, "*");
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0], "*");
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal as ts.Expression, "*");
  });
  return names;
}

/** The values a module declares and exports. Types are left out: the compiler erases them. */
function exportedValues(source: ts.SourceFile): string[] {
  const found: string[] = [];
  for (const node of source.statements) {
    const exported = ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) && node.name) found.push(node.name.text);
    else if (ts.isVariableStatement(node)) for (const d of node.declarationList.declarations) if (ts.isIdentifier(d.name)) found.push(d.name.text);
  }
  return found;
}

/** How often a name appears as an identifier in its own module, its declaration included. */
function mentions(source: ts.SourceFile, name: string): number {
  let n = 0;
  walk(source, (node) => {
    if (ts.isIdentifier(node) && node.text === name) n += 1;
  });
  return n;
}

describe("exports", () => {
  it("are used by product code, not by tests alone", () => {
    const users = ["src", "scripts", "e2e"].flatMap((dir) => files(dir)).filter((file) => !file.startsWith("e2e/.run/") && !OUTSIDE.test(file) && !file.startsWith("e2e/"));
    const parsed = new Map(users.map((file) => [file, parseSource(path.join(ROOT, file))]));
    const used = new Set([...parsed].flatMap(([file, source]) => [...usesOf(file, source)]));
    const unused = [...parsed]
      .filter(([file]) => file.startsWith("src/") && !FRAMEWORK_FILES.test(file) && !used.has(`${file}#*`))
      .flatMap(([file, source]) => exportedValues(source).filter((name) => !used.has(`${file}#${name}`) && mentions(source, name) < 2).map((name) => `${file}#${name}`));
    expect(unused.sort(), "No product code uses an export listed here but not in HELD_BY_TESTS. Delete it with its tests, or call it where the same logic is written by hand. Take an entry out of the list once its export is used or gone.").toEqual(Object.keys(HELD_BY_TESTS).sort());
  }, 60_000);
});
