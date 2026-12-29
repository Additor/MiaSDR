import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { parseSource } from "./source-ast";

/**
 * A doc comment stands right above the code it describes. One left behind by a moved or deleted function describes whatever
 * comes next, and the next reader copies the false rule. A header of the whole file may stand alone, before the first statement
 * after the imports.
 */
const ROOT = path.resolve(__dirname, "../..");

const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (name === "node_modules" || name.startsWith(".")) return [];
    if (statSync(file).isDirectory()) return filesUnder(file);
    return /\.(tsx?|mjs)$/.test(name) ? [file] : [];
  });

const isDirective = (node: ts.Statement) => ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression);

/** The doc comments that describe nothing, as `line: text`. */
function strayDocComments(file: string, text: string): string[] {
  const at = [...text.matchAll(/\/\*\*/g)].map((match) => match.index);
  const source = parseSource(file, text);
  const first = source.statements.find((node) => !ts.isImportDeclaration(node) && !isDirective(node));
  const headerEnd = (first ?? source.endOfFileToken).getFullStart();
  const seen = new Set<number>();
  const stray: string[] = [];
  const visit = (node: ts.Node) => {
    if (!at.some((pos) => pos >= node.pos && pos < Math.max(node.end, node.pos + 1))) return;
    const docs = (ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []).filter((range) => text.startsWith("/**", range.pos) && !seen.has(range.pos));
    const ends = node.kind === ts.SyntaxKind.EndOfFileToken || node.kind === ts.SyntaxKind.CloseBraceToken;
    docs.forEach((range, index) => {
      seen.add(range.pos);
      const last = index === docs.length - 1;
      const detached = /\n[ \t]*\r?\n/.test(text.slice(range.end, node.getStart()));
      const isHeader = node.getFullStart() <= headerEnd && index === 0 && (detached || !last);
      if (isHeader || (last && !ends && !detached)) return;
      stray.push(`${source.getLineAndCharacterOfPosition(range.pos).line + 1}: ${text.slice(range.pos, range.end).replace(/\s+/g, " ").slice(0, 100)}`);
    });
    node.getChildren(source).forEach(visit);
  };
  visit(source);
  return stray;
}

describe("doc comments", () => {
  it("stand right above the code they describe", () => {
    const stray = ["src", "e2e", "scripts"].flatMap((dir) => filesUnder(path.join(ROOT, dir))).flatMap((file) => strayDocComments(file, readFileSync(file, "utf8")).map((found) => `${path.relative(ROOT, file)}:${found}`));
    expect(stray, "This doc comment describes nothing. Move it right above the code it is about, join it with the comment below, or delete it.").toEqual([]);
  });

  it("are caught when a function moved away from under them", () => {
    const at = (text: string) => strayDocComments("sample.ts", text).map((found) => found.split(":")[0]);
    expect(at("/** Header. */\n\nimport a from 'a';\n\n/** About b. */\nconst b = a;\n")).toEqual([]);
    expect(at("import a from 'a';\n\n/** Header. */\n\n/** About b. */\nconst b = a;\n")).toEqual([]);
    expect(at("const a = 1;\n/** Moved away. */\n/** About b. */\nconst b = a;\n")).toEqual(["2"]);
    expect(at("const a = 1;\n/** Moved away. */\n\nconst b = a;\n")).toEqual(["2"]);
    expect(at("const a = 1;\n/** Moved away. */\n")).toEqual(["2"]);
    expect(at("interface A {\n  b: string;\n  /** Moved away. */\n}\n")).toEqual(["3"]);
  });
});
