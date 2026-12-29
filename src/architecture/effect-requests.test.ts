import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { productFiles } from "./db-statements";
import { disk, parseSource, resolveSource, walk, type SourceReader } from "./source-ast";

/**
 * ESLint refuses a request, an `await` and a promise inside an effect, but it reads one file: a helper that sends the request
 * and returns nothing looks harmless there. This test follows the functions an effect calls, through their files, to the
 * modules that send requests.
 */
const REQUESTS = new Set(["fetch", "callApi", "gridRequest", "cellRequest", "downloadFile", "startTurn"]);
/** The helpers an effect may start a request with. They cancel, order and report. */
const LOADERS = new Set(["src/app/_lib/use-load.ts", "src/app/_lib/polling.ts", "src/app/_lib/use-polling.ts"]);

/** Effects whose request has a reason, as `file: function`. The lint exception next to the call says why. */
const ONCE: Record<string, string> = {
  "src/app/(app)/mia/_components/chat-view.tsx: send": "The question arrived with the page, so opening it is the ask.",
  "src/app/(app)/settings/linkedin/linkedin-panel.tsx: finishWizard": "The return from the Unipile wizard.",
};

interface Module {
  ast: ts.SourceFile;
  functions: Map<string, ts.Node>;
  imports: Map<string, { from: string; name: string }>;
}

function reader(files: SourceReader) {
  const modules = new Map<string, Module>();
  const open = (file: string): Module => {
    const known = modules.get(file);
    if (known) return known;
    const ast = parseSource(file, files.read(file));
    const functions = new Map<string, ts.Node>();
    const imports = new Map<string, { from: string; name: string }>();
    walk(ast, (node) => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body) functions.set(node.name.text, node.body);
      // `const load = () => …`, and the same inside `useCallback(…)` or `useEffectEvent(…)`.
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const init = ts.isCallExpression(node.initializer) && node.initializer.arguments.length > 0 ? node.initializer.arguments[0] : node.initializer;
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) functions.set(node.name.text, init.body);
      }
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
        for (const e of node.importClause.namedBindings.elements) imports.set(e.name.text, { from: node.moduleSpecifier.text, name: (e.propertyName ?? e.name).text });
      }
    });
    const found = { ast, functions, imports };
    modules.set(file, found);
    return found;
  };

  /** Whether running `body` sends a request. A function it only hands on, such as a click handler, does not run here. */
  const sends = (file: string, body: ts.Node, seen: Set<ts.Node>): boolean => {
    if (seen.has(body)) return false;
    seen.add(body);
    return calls(body).some((name) => named(file, name, seen));
  };
  const named = (file: string, name: string, seen: Set<ts.Node>): boolean => {
    const own = open(file);
    const local = own.functions.get(name);
    if (local) return sends(file, local, seen);
    if (REQUESTS.has(name)) return true;
    const imported = own.imports.get(name);
    const target = imported && resolveSource(file, imported.from, files);
    return !!target && !LOADERS.has(target) && named(target, imported.name, seen);
  };

  return (file: string): string[] => {
    const found = new Set<string>();
    walk(open(file).ast, (node) => {
      if (!ts.isCallExpression(node) || !/^(?:React\.)?use(?:Layout|Insertion)?Effect$/.test(node.expression.getText())) return;
      const body = node.arguments[0];
      if (body && (ts.isArrowFunction(body) || ts.isFunctionExpression(body))) for (const name of calls(body.body)) if (named(file, name, new Set())) found.add(`${file}: ${name}`);
    });
    return [...found];
  };
}

/** The names `body` calls when it runs, not those inside a listener or a cleanup it only creates. */
function calls(body: ts.Node): string[] {
  const names: string[] = [];
  const visit = (node: ts.Node) => {
    if (node !== body && ts.isFunctionLike(node) && !(ts.isCallExpression(node.parent) && node.parent.arguments.includes(node as unknown as ts.Expression) && ts.isPropertyAccessExpression(node.parent.expression) && /^(?:then|catch|finally|map|forEach|flatMap)$/.test(node.parent.expression.name.text)) && !invoked(node)) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) names.push(node.expression.text);
    ts.forEachChild(node, visit);
  };
  visit(body);
  return names;
}

/** `(async () => { … })()`. */
function invoked(node: ts.Node): boolean {
  let outer = node.parent;
  while (ts.isParenthesizedExpression(outer)) outer = outer.parent;
  return ts.isCallExpression(outer) && ts.isParenthesizedExpression(outer.expression);
}

describe("requests in effects", () => {
  it("start in no function an effect calls, wherever it lives", () => {
    const requests = reader(disk);
    const found = productFiles()
      .filter((file) => /^(?:app|components)\//.test(file))
      .map((file) => path.posix.join("src", file))
      .filter((file) => !LOADERS.has(file))
      .flatMap(requests);
    expect(
      found.sort(),
      "This function sends a request, and the effect calls it. Load with `useLoad` from @/app/_lib/use-load, or poll with `usePolling`. A change belongs in the handler of the click that asks for it.",
    ).toEqual(Object.keys(ONCE).sort());
  });

  const page = (body: string, head = "") => `import { useEffect } from "react";\n${head}\nexport function Page() {\n  useEffect(() => {\n    ${body}\n  }, []);\n}\n`;
  const found = (files: Record<string, string>) => reader({ read: (file) => files[file], exists: (file) => file in files })("src/app/page.tsx");

  it("follows a helper in the file, an import and a renamed import", () => {
    expect(found({ "src/app/page.tsx": page("load();", 'const load = () => { void callApi("/x", "GET"); };') })).toEqual(["src/app/page.tsx: load"]);
    const helper = 'export function read() { send(); }\nconst send = () => void callApi("/x", "GET");';
    expect(found({ "src/app/page.tsx": page("read();", 'import { read } from "./helper";'), "src/app/helper.ts": helper })).toEqual(["src/app/page.tsx: read"]);
    expect(found({ "src/app/page.tsx": page("go();", 'import { read as go } from "@/app/helper";'), "src/app/helper.ts": helper })).toEqual(["src/app/page.tsx: go"]);
  });

  it("leaves a listener that sends on a click alone", () => {
    expect(found({ "src/app/page.tsx": page('const on = () => send();\n    document.addEventListener("click", on);', 'const send = () => void callApi("/x", "POST");') })).toEqual([]);
  });
});
