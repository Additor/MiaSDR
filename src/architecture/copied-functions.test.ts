import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { sourceFiles } from "./context-layers";
import { parseSource, walk } from "./source-ast";

/**
 * A helper has one owner. Two functions with the same body drift apart: one gets the fix, and the next reader copies the other.
 * The test compares the tokens of every named function, so another name, other parameter names or other spacing make no difference.
 */
const ROOT = path.resolve(__dirname, "../..");
/** Shorter bodies are one call or one expression, which two modules may share by chance. */
const MIN_TOKENS = 15;

/** Bodies that may stand twice, by the names that hold them, with the reason. Shrink only. */
const PAIRS: Record<string, string> = {
  update: "Each campaign editor patches its own list of steps with `patchAt`.",
  "enrollLeads, enrollLinkedInLeads": "Each passes its own channel's `lifecycle` to the shared `enrollOn`.",
};

type WithBody = ts.FunctionLikeDeclaration & { body: ts.Node };

/** A body as its tokens, with each parameter named by its position. */
function tokensOf(source: ts.SourceFile, fn: WithBody): string[] {
  const parameters = fn.parameters.map((p) => p.name.getText(source));
  const tokens: string[] = [];
  const visit = (node: ts.Node) => {
    const children = node.getChildren(source).filter((child) => !ts.isJSDoc(child));
    if (children.length > 0) {
      children.forEach(visit);
      return;
    }
    const text = node.getText(source);
    const isProperty = ts.isIdentifier(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
    const position = ts.isIdentifier(node) && !isProperty ? parameters.indexOf(text) : -1;
    if (text) tokens.push(position === -1 ? text : `$${position}`);
  };
  visit(fn.body);
  return tokens;
}

/** The name a reader calls the function by, or null for one passed in place. */
function nameOf(node: ts.Node, source: ts.SourceFile): string | null {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return node.name?.getText(source) ?? null;
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return null;
  return ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : null;
}

function copies(files: Array<{ file: string; text: string }>): Array<{ names: string; places: string[] }> {
  const byBody = new Map<string, Array<{ name: string; place: string }>>();
  for (const { file, text } of files) {
    const source = parseSource(file, text);
    walk(source, (node) => {
      const name = nameOf(node, source);
      if (name === null || !(node as Partial<WithBody>).body) return;
      const tokens = tokensOf(source, node as WithBody);
      if (tokens.length < MIN_TOKENS) return;
      const key = tokens.join(" ");
      const place = `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${name}`;
      byBody.set(key, [...(byBody.get(key) ?? []), { name, place }]);
    });
  }
  return [...byBody.values()]
    .filter((found) => found.length > 1)
    .map((found) => ({ names: [...new Set(found.map((f) => f.name))].sort().join(", "), places: found.map((f) => f.place) }));
}

describe("copied functions", () => {
  it("have one owner", () => {
    const found = copies(sourceFiles(path.join(ROOT, "src")).map((file) => ({ file: path.relative(ROOT, file), text: readFileSync(file, "utf8") })));
    const offenders = found.filter(({ names }) => !(names in PAIRS)).map(({ places }) => places.join(" = "));
    expect(offenders, "These functions have one body. Keep one, export it from the lowest layer both can import (src/shared for text, numbers and values), and call it from the other place.").toEqual([]);
    expect(Object.keys(PAIRS).filter((names) => !found.some((f) => f.names === names)), "This pair is gone. Take it out of PAIRS.").toEqual([]);
  });

  it("are found under another name and with other parameter names", () => {
    const batch = (name: string, a: string, b: string) => `const ${name} = <T>(${a}: T[], ${b}: number) => { const out = []; for (let i = 0; i < ${a}.length; i += ${b}) out.push(${a}.slice(i, i + ${b})); return out; };`;
    expect(copies([{ file: "a.ts", text: batch("chunks", "items", "size") }, { file: "b.ts", text: batch("batched", "rows", "n") }])).toEqual([{ names: "batched, chunks", places: ["a.ts:1 chunks", "b.ts:1 batched"] }]);
  });

  it("are not two queries on different columns", () => {
    const get = (key: string) => `const by_${key} = (${key}: string) => db.select().from(rows).where(and(eq(rows.organizationId, org), eq(rows.${key}, ${key})));`;
    expect(copies([{ file: "a.ts", text: `${get("id")}\n${get("key")}` }])).toEqual([]);
  });
});
