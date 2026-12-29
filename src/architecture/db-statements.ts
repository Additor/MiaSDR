import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { sourceFiles } from "./context-layers";
import { parseSource, walk } from "./source-ast";

/*
 * Finds the database statements of a source file for the status and tenant scans. It reads the syntax tree, so an alias
 * (`const d = drafts`), a namespace (`schema.drafts`), an interpolated table (`update ${drafts} d`), a comment or a line
 * break does not hide a statement, and the text of a comment never counts as code.
 */

export type StatementKind = "select" | "insert" | "update" | "delete";

/** One table a statement names, by its Drizzle binding (`campaignEnrollments`), and the names its columns go by in the statement. */
export interface TableUse {
  binding: string;
  /** `e` in `campaign_enrollments e`, the local constant in `.update(d)`, or the table's own name. */
  names: string[];
}

export interface DbStatement {
  kind: StatementKind;
  raw: boolean;
  /** The table an insert, update or delete writes, or the first table a select reads. */
  target: TableUse;
  /** Every table the statement names, target included, subqueries included. */
  tables: TableUse[];
  /** The whole statement: the Drizzle call chain, or the `sql` template. */
  node: ts.Node;
  line: number;
  /** The nearest named function, method or constant around the statement. */
  owner: string;
}

/** Table names by SQL name (`campaign_enrollments`) to Drizzle binding. */
export type TableNames = ReadonlyMap<string, string>;

export const isSqlTemplate = (node: ts.Node): node is ts.TaggedTemplateExpression => ts.isTaggedTemplateExpression(node) && /^sql\b/.test(node.tag.getText());

/** The name of the function, method or constant around `node`, or `<top>`. */
export function ownerName(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if ((ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) && n.name) return n.name.getText();
    if ((ts.isPropertyAssignment(n) || ts.isVariableDeclaration(n)) && n.initializer && (ts.isFunctionLike(n.initializer) || (ts.isVariableDeclaration(n) && ts.isSourceFile(n.parent.parent.parent)))) return n.name.getText();
  }
  return "<top>";
}

/** What each local constant that holds a table stands for: `const d = drafts`, `alias(drafts, "d")`, `a ? drafts : sends`. */
function tableConstants(ast: ts.SourceFile, bindings: ReadonlySet<string>): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const add = (name: string, tables: string[]) => tables.length > 0 && found.set(name, tables);
  walk(ast, (node) => {
    if (ts.isImportSpecifier(node) && node.propertyName && bindings.has(node.propertyName.text)) add(node.name.text, [node.propertyName.text]);
    if (ts.isBindingElement(node) && node.propertyName && ts.isIdentifier(node.name) && bindings.has(node.propertyName.getText())) add(node.name.text, [node.propertyName.getText()]);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) add(node.name.text, tablesOf(node.initializer, bindings, found));
  });
  return found;
}

/** The tables an expression can stand for. Empty when it is not a table. */
function tablesOf(node: ts.Expression, bindings: ReadonlySet<string>, constants: ReadonlyMap<string, string[]>): string[] {
  if (ts.isIdentifier(node)) return constants.get(node.text) ?? (bindings.has(node.text) ? [node.text] : []);
  if (ts.isPropertyAccessExpression(node)) return ts.isIdentifier(node.expression) && bindings.has(node.name.text) && !bindings.has(node.expression.text) ? [node.name.text] : [];
  if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse].flatMap((n) => tablesOf(n, bindings, constants));
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) return tablesOf(node.expression, bindings, constants);
  if (ts.isCallExpression(node) && node.expression.getText() === "alias" && node.arguments.length > 0) return tablesOf(node.arguments[0], bindings, constants);
  return [];
}

/** The outermost call of the chain `node` starts: `tx.update(t)` gives `tx.update(t).set(…).where(…)`. */
export function chainOf(node: ts.Node): ts.Node {
  let top = node;
  for (let n = node.parent; n && ((ts.isPropertyAccessExpression(n) && n.expression === top) || (ts.isCallExpression(n) && n.expression === top)); n = n.parent) top = n;
  return top;
}

/** The call of `method` in the chain that ends at `top`, or null. Calls inside arguments do not count. */
export function chainCall(top: ts.Node, method: string): ts.CallExpression | null {
  for (let n: ts.Node = top; ; ) {
    if (ts.isCallExpression(n)) {
      if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === method) return n;
      n = n.expression;
    } else if (ts.isPropertyAccessExpression(n)) n = n.expression;
    else return null;
  }
}

/** The text of a `sql` template with SQL and code comments blanked, nested templates included. Every position stays the same. */
export const templateText = (node: ts.TaggedTemplateExpression) => node.template.getText().replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, blank);

/** `text` as spaces of the same length. */
export const blank = (text: string) => text.replace(/[^\n]/g, " ");

/** Every `(…)` group of `text` emptied, so what is left stands at the top level. Positions stay the same. */
export function topLevel(text: string): string {
  let depth = 0;
  return [...text].map((c) => {
    if (c === ")") depth -= 1;
    const kept = depth <= 0 ? c : " ";
    if (c === "(") depth += 1;
    return kept;
  }).join("");
}

const WORDS = new Set(["set", "where", "on", "using", "join", "left", "right", "inner", "cross", "full", "lateral", "order", "group", "limit", "returning", "for", "values", "select", "union", "default", "tablesample", "and", "or", "as", "do"]);

/** Every table a raw statement names after `from`, `join`, `update`, `into` or a comma of a `from` list, with its alias. */
function rawTables(text: string, names: TableNames, bindings: ReadonlySet<string>, constants: ReadonlyMap<string, string[]>): Array<TableUse & { verb: string; index: number }> {
  const found: Array<TableUse & { verb: string; index: number }> = [];
  const table = String.raw`(?:(?:public\.)?"?(\w+)"?|\$\{\s*(?:\w+\.)?(\w+)\s*\})(?:\s+(?:as\s+)?([a-z_]\w*))?`;
  const add = (verb: string, index: number, m: RegExpMatchArray) => {
    const targets = m[1] ? [names.get(m[1])] : (constants.get(m[2]) ?? [bindings.has(m[2]) ? m[2] : undefined]);
    const alias = m[3] && !WORDS.has(m[3].toLowerCase()) ? m[3] : undefined;
    for (const binding of targets) if (binding) found.push({ verb, index, binding, names: alias ? [alias] : [m[1] ?? m[2]] });
  };
  for (const m of text.matchAll(new RegExp(String.raw`\b(delete\s+from|insert\s+into|update|from|join)\s+(?:only\s+)?(?=[\w"$])`, "gi"))) {
    if (/\b(?:do|for|for\s+no\s+key)\s+$/i.test(text.slice(0, m.index)) || (m[1].toLowerCase() === "from" && /\bdelete\s+$/i.test(text.slice(0, m.index)))) continue;
    let at = m.index + m[0].length;
    for (let first = true; ; first = false) {
      const next = new RegExp(first ? `^${table}` : String.raw`^\s*,\s*${table}`, "i").exec(text.slice(at));
      if (!next) break;
      add(m[1].toLowerCase().replace(/\s+/g, " "), m.index, next);
      at += next[0].length;
      if (m[1].toLowerCase() !== "from") break;
    }
  }
  return found;
}

const KIND_OF_VERB: Record<string, StatementKind> = { "delete from": "delete", "insert into": "insert", update: "update", from: "select", join: "select" };

/** The statements of one source file that name a table of `names`. A nested `sql` fragment belongs to the template around it. */
export function dbStatements(file: string, text: string | undefined, names: TableNames): DbStatement[] {
  const ast = parseSource(file, text);
  const bindings = new Set(names.values());
  const constants = tableConstants(ast, bindings);
  const found: DbStatement[] = [];
  const at = (node: ts.Node) => ({ node, line: ast.getLineAndCharacterOfPosition(node.getStart()).line + 1, owner: ownerName(node) });

  walk(ast, (node) => {
    if (isSqlTemplate(node)) {
      if (ts.isTemplateSpan(node.parent)) return;
      const text = templateText(node);
      const uses = rawTables(text, names, bindings, constants);
      // The table a select starts from, not the one a subquery of its select list counts.
      const outer = /^`\s*select\b/i.test(text) ? topLevel(text) : text;
      const first = uses.find((u) => outer[u.index] !== " ") ?? uses[0];
      const writes = uses.filter((u) => KIND_OF_VERB[u.verb] !== "select");
      for (const use of writes.length > 0 ? writes : first ? [first] : []) found.push({ kind: KIND_OF_VERB[use.verb], raw: true, target: use, tables: uses, ...at(node) });
      return;
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || node.arguments.length === 0) return;
    const method = node.expression.name.text;
    const kind = ({ update: "update", insert: "insert", delete: "delete", from: "select" } as Record<string, StatementKind | undefined>)[method];
    if (!kind) return;
    const targets = tablesOf(node.arguments[0], bindings, constants);
    if (targets.length === 0) return;
    const top = chainOf(node);
    const local = node.arguments[0].getText();
    const joined: TableUse[] = [];
    walk(top, (n) => {
      if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) || !/^(from|\w*[jJ]oin)$/.test(n.expression.name.text) || n.arguments.length === 0) return;
      for (const binding of tablesOf(n.arguments[0], bindings, constants)) joined.push({ binding, names: [n.arguments[0].getText()] });
    });
    for (const binding of targets) found.push({ kind, raw: false, target: { binding, names: [local] }, tables: [{ binding, names: [local] }, ...joined], ...at(top) });
  });
  return found;
}

const SRC = path.resolve(__dirname, "..");

/** Product code: every source file but the architecture tests and the test support. By path relative to src, sorted. */
export const productFiles = (): string[] =>
  sourceFiles(SRC)
    .map((file) => path.relative(SRC, file).split(path.sep).join("/"))
    .filter((file) => !/^(?:architecture|test-support)\//.test(file))
    .sort();

/** Every table declared under src: SQL name to Drizzle binding, the bindings whose rows carry an `organization_id`, and those whose rows a worker claims with a `claim_token`. */
export function tableCatalog(): { names: TableNames; scoped: ReadonlySet<string>; claimed: ReadonlySet<string> } {
  const names = new Map<string, string>();
  const scoped = new Set<string>();
  const claimed = new Set<string>();
  for (const file of productFiles().filter((name) => name.endsWith("schema.ts"))) {
    walk(parseSource(file, readFileSync(path.join(SRC, file), "utf8")), (node) => {
      if (!ts.isVariableDeclaration(node) || !node.initializer || !ts.isCallExpression(node.initializer) || node.initializer.expression.getText() !== "pgTable") return;
      const [name, columns] = node.initializer.arguments;
      if (!ts.isStringLiteralLike(name)) return;
      names.set(name.text, node.name.getText());
      const has = (column: string) => ts.isObjectLiteralExpression(columns) && columns.properties.some((p) => p.name?.getText() === column);
      if (has("organizationId")) scoped.add(node.name.getText());
      if (has("claimToken")) claimed.add(node.name.getText());
    });
  }
  return { names, scoped, claimed };
}
