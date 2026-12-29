import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { productFiles } from "./db-statements";
import { parseSource, walk } from "./source-ast";

/**
 * A value a module keeps between calls is one per process and one per bundle: another instance of the app does not see it,
 * Next can load the module twice, and on the server every request shares it. So a lock, a cache or a registry at the top of a
 * module needs a reason here. `processGlobal` holds what one process must own once, such as the database pool.
 */
const KEPT: Record<string, string> = {
  "app/(app)/campaigns/[id]/_components/unsaved-edits.ts#edits": "Browser only: a small store that `useSyncExternalStore` reads, because the editors and the controls are separate client trees.",
  "app/(app)/campaigns/[id]/_components/unsaved-edits.ts#listeners": "The listeners of that store.",
  "app/(app)/inbox/[id]/_lib/draft-edits.ts#current": "Browser only: the one reply editor of the page, registered and cleared by its effect.",
  "contexts/grid/application/cell-events.ts#listeners": "A registry filled at startup and only read after. Each bundle that loads it registers its own.",
  "contexts/mia/application/chat-use-cases.ts#live": "Abort handles, which no database can hold. A stop also marks the row, which another process reads at its next save.",
  "contexts/outreach/infrastructure/contact-guard.ts#contactGuardStats": "A counter that only tests read, to prove the trigger never had to step in.",
  "contexts/outreach/linkedin/infrastructure/vendors/linkedapi/linkedapi-http.ts#listings": "A short cache of a vendor's list. A second process asks once more.",
  "platform/db/errors.ts#lockRetryStats": "A counter that only tests read, to prove how often a lock error was retried.",
  "platform/db/migration-status.ts#shipped": "The build's own migration count, which never changes while it runs.",
  "shared/env.ts#cached": "The parsed environment, which never changes while the process runs.",
  "shared/format-time.ts#formatters": "Formatters by time zone: slow to build, and the same in every process.",
  "shared/time-zone.ts#clocks": "Formatters by time zone: slow to build, and the same in every process.",
};

const SRC = path.resolve(__dirname, "..");
const COLLECTION = /^(?:Map|Set|WeakMap|WeakSet|Array)$/;
const CHANGES = /^(?:set|add|delete|clear|push|pop|shift|unshift|splice|sort|reverse|fill)$/;
const ASSIGNS = (kind: ts.SyntaxKind) => kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

/** The constant at the start of `a.b[c]`, or null. */
function rootName(node: ts.Expression): string | null {
  let n = node;
  while (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isNonNullExpression(n) || ts.isParenthesizedExpression(n) || ts.isAsExpression(n)) n = n.expression;
  return ts.isIdentifier(n) ? n.text : null;
}

/** The names at the top of a module, or in a static field, whose value changes after it loads. */
function moduleState(file: string, text: string): string[] {
  const ast = parseSource(file, text);
  const constants = new Map<string, ts.Expression | undefined>();
  const found = new Set<string>();
  for (const statement of ast.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const reassigned = !(statement.declarationList.flags & ts.NodeFlags.Const);
    for (const declaration of statement.declarationList.declarations) {
      const name = declaration.name.getText();
      constants.set(name, declaration.initializer);
      if (reassigned) found.add(name);
    }
  }
  /** Built by a call, such as `processGlobal()` or `createContext()`: that function answers for it. A plain literal, `new Map()` and the like do not. */
  const plain = (name: string) => {
    let init = constants.get(name);
    while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init))) init = init.expression;
    if (!init) return false;
    return ts.isArrayLiteralExpression(init) || ts.isObjectLiteralExpression(init) || (ts.isNewExpression(init) && COLLECTION.test(init.expression.getText()));
  };
  walk(ast, (node) => {
    if (ts.isPropertyDeclaration(node) && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) && !node.modifiers.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword)) found.add(`${(node.parent as ts.ClassDeclaration).name?.text}.${node.name.getText()}`);
    let changed: string | null = null;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && CHANGES.test(node.expression.name.text)) changed = rootName(node.expression.expression);
    else if (ts.isBinaryExpression(node) && ASSIGNS(node.operatorToken.kind) && !ts.isIdentifier(node.left)) changed = rootName(node.left);
    else if (ts.isDeleteExpression(node)) changed = rootName(node.expression);
    if (changed && plain(changed) && !shadowed(node, changed)) found.add(changed);
  });
  // An empty collection has no use unless something fills it, here or in the module that imports it.
  for (const [name, init] of constants) if (init && ts.isNewExpression(init) && COLLECTION.test(init.expression.getText()) && !init.arguments?.length) found.add(name);
  return [...found].sort();
}

/** Whether a function around `node` has its own `name`, as a parameter or a local. */
function shadowed(node: ts.Node, name: string): boolean {
  for (let n: ts.Node | undefined = node.parent; n && !ts.isSourceFile(n); n = n.parent) {
    if (ts.isFunctionLike(n) && n.parameters.some((p) => new RegExp(`\\b${name}\\b`).test(p.name.getText()))) return true;
    if (ts.isBlock(n) && n.statements.some((s) => ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => new RegExp(`\\b${name}\\b`).test(d.name.getText())))) return true;
  }
  return false;
}

describe("module state", () => {
  it("stands only where a reason says why one process may keep it", () => {
    const found = productFiles().flatMap((file) => moduleState(file, readFileSync(path.join(SRC, file), "utf8")).map((name) => `${file}#${name}`));
    expect(
      found.sort(),
      "Another process does not see this value. A lock or a queue: claim a row (src/platform/db/claim.ts). One object per process: `processGlobal` from @/shared/process-global. Shared state in the browser: a store read with `useSyncExternalStore`, or a parent's state. A cache that may differ between processes goes in KEPT with its reason.",
    ).toEqual(Object.keys(KEPT).sort());
  });

  it("finds a counter, a filled collection, a changed object and a static field", () => {
    expect(moduleState("a.ts", "let busy = false;\nexport const run = () => { busy = true; };")).toEqual(["busy"]);
    expect(moduleState("a.ts", "const seen = new Set<string>();")).toEqual(["seen"]);
    expect(moduleState("a.ts", 'const seen = new Set(["a"]);\nexport const f = (x: string) => seen.add(x);')).toEqual(["seen"]);
    expect(moduleState("a.ts", "const queue: string[] = [];\nexport const f = (x: string) => queue.push(x);")).toEqual(["queue"]);
    expect(moduleState("a.ts", "const state = { n: 0 };\nexport const f = () => { state.n += 1; };")).toEqual(["state"]);
    expect(moduleState("a.ts", "export class Lock { static held = false; }")).toEqual(["Lock.held"]);
  });

  it("leaves constants, locals and process globals alone", () => {
    expect(moduleState("a.ts", 'const NAMES = new Set(["a"]);\nconst NONE: string[] = [];\nexport const f = () => NAMES.has("a") || NONE.length;')).toEqual([]);
    expect(moduleState("a.ts", "const rows = [1];\nexport const f = () => { const rows: number[] = []; rows.push(1); return rows; };")).toEqual([]);
    expect(moduleState("a.ts", "const held = processGlobal<{ db?: Db }>();\nexport const f = () => (held.db ??= open());")).toEqual([]);
  });
});
