import ts from "typescript";
import { chainCall, dbStatements, templateText, type DbStatement, type TableNames, type TableUse } from "./db-statements";

/*
 * The scan behind status-guards.test.ts: updates and upserts that write a `status` without naming the statuses it moves
 * from. The guard has to filter the row the statement writes, so the status in SET, a status of another table and one
 * inside a subquery do not count.
 */

export interface StatusRule {
  /** Drizzle binding of the table. */
  table: string;
  /** Functions that build the guard, besides `eq`, `inArray`, `ne` and `notInArray` on the status column. */
  helpers: string[];
}

/** The initializer of the constant `name` refers to, looked up from the innermost block outward. A parameter hides an outer constant. */
function constantOf(name: ts.Identifier): ts.Expression | undefined {
  for (let scope: ts.Node | undefined = name.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((p) => p.name.getText().split(/\W+/).includes(name.text))) return undefined;
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const found = statement.declarationList.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === name.text);
      if (found) return found.initializer;
    }
  }
  return undefined;
}

/** `text` without its subqueries: every parenthesis that opens with `select`, nested ones included. */
function withoutSubqueries(text: string): string {
  for (;;) {
    const open = /\(\s*select\b/i.exec(text);
    if (!open) return text;
    let depth = 0;
    let end = open.index;
    for (; end < text.length; end++) {
      if (text[end] === "(") depth++;
      else if (text[end] === ")" && --depth === 0) break;
    }
    text = text.slice(0, open.index) + text.slice(end + 1);
  }
}

/** Whether a SQL condition filters the written row on its status, by alias, by column reference or through a helper. */
function sqlGuards(condition: string, target: TableUse, helpers: string[]): boolean {
  const text = withoutSubqueries(condition);
  const own = target.names.flatMap((name) => [`\\$\\{\\s*(?:\\w+\\.)?${name}\\.status\\s*\\}`, `(?<![\\w.])${name}\\.status\\b`]);
  const column = [...own, '(?<![.\\w}"])status\\b'].join("|");
  return new RegExp(`\\$\\{\\s*(?:(?:${["(?!)", ...helpers].join("|")})\\b)|(?:${column})\\s*(?:=|<>|!=|in\\b|not\\s+in\\b)`, "i").test(text);
}

/** Whether a Drizzle condition does. A query builder inside it (`tx.select(…)`) is another statement. */
function builtGuards(node: ts.Node, target: TableUse, helpers: string[], seen = new Set<ts.Node>()): boolean {
  if (seen.has(node)) return false;
  seen.add(node);
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isPropertyAccessExpression(callee) && /^(?:select|selectDistinct|from|where)$/.test(callee.name.text)) return false;
    if (ts.isIdentifier(callee)) {
      if (helpers.includes(callee.text)) return true;
      // An `or` guards only when every branch does.
      if (callee.text === "or") return node.arguments.length > 0 && node.arguments.every((a) => builtGuards(a, target, helpers, new Set(seen)));
      if (/^(?:eq|inArray|ne|notInArray)$/.test(callee.text)) return target.names.some((name) => node.arguments[0]?.getText() === `${name}.status`);
    }
  }
  if (ts.isTaggedTemplateExpression(node)) return sqlGuards(templateText(node), target, helpers);
  if (ts.isIdentifier(node)) {
    if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) return false;
    const from = constantOf(node);
    return from !== undefined && builtGuards(from, target, helpers, seen);
  }
  return ts.forEachChild(node, (child) => builtGuards(child, target, helpers, seen)) ?? false;
}

/** Whether the object given to `.set(…)` can hold a `status`. A value the file does not define counts as one that can. */
function setsStatus(node: ts.Expression): boolean {
  if (ts.isObjectLiteralExpression(node)) return node.properties.some((p) => (ts.isSpreadAssignment(p) ? setsStatus(p.expression) : p.name?.getText().replace(/["']/g, "") === "status"));
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return setsStatus(node.expression);
  if (ts.isConditionalExpression(node)) return setsStatus(node.whenTrue) || setsStatus(node.whenFalse);
  if (ts.isIdentifier(node)) {
    const from = constantOf(node);
    return from === undefined || setsStatus(from);
  }
  return true;
}

/** Splits a raw statement that writes `target` into its SET clauses and the condition of each. */
function rawWrites(text: string, target: TableUse, raw: string): Array<{ set: string; condition: string }> {
  const table = `(?:(?:public\\.)?"?${raw}"?|\\$\\{\\s*(?:\\w+\\.)?\\w+\\s*\\})`;
  const found: Array<{ set: string; condition: string }> = [];
  const starts = [new RegExp(`\\bupdate\\s+(?:only\\s+)?${table}(?:\\s+(?:as\\s+)?\\w+)?\\s+set\\b`, "gi"), /\bdo\s+update\s+set\b/gi];
  for (const start of starts) {
    for (const m of text.matchAll(start)) {
      // The statement ends where its own CTE parenthesis closes.
      let depth = 0;
      let end = m.index;
      for (; end < text.length && depth >= 0; end++) depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
      const body = withoutSubqueries(text.slice(m.index + m[0].length, depth < 0 ? end - 1 : end));
      const where = body.search(/\bwhere\b/i);
      found.push({ set: (where < 0 ? body : body.slice(0, where)).split(/\bfrom\b|\breturning\b/i)[0], condition: where < 0 ? "" : body.slice(where) });
    }
  }
  return found;
}

/** The statements of a file that write a status of `rule.table` without its guard. */
export function unguardedStatusWrites(file: string, text: string | undefined, names: TableNames, rule: StatusRule): DbStatement[] {
  const statements = dbStatements(file, text, names).filter((s) => (s.kind === "update" || s.kind === "insert") && s.target.binding === rule.table);
  if (statements.length === 0) return [];
  const sqlName = [...names].find(([, binding]) => binding === rule.table)?.[0] ?? rule.table;
  return statements.filter((s) => {
    if (s.raw && ts.isTaggedTemplateExpression(s.node)) {
      const target = s.kind === "insert" ? { ...s.target, names: [...s.target.names, sqlName] } : s.target;
      return rawWrites(templateText(s.node), target, sqlName).some((w) => /(?:^|[,\s(])"?status"?\s*=/i.test(w.set) && !sqlGuards(w.condition, target, rule.helpers));
    }
    if (s.kind === "update") {
      const set = chainCall(s.node, "set");
      const where = chainCall(s.node, "where");
      return set !== null && setsStatus(set.arguments[0]) && !(where && builtGuards(where.arguments[0], s.target, rule.helpers));
    }
    const upsert = chainCall(s.node, "onConflictDoUpdate")?.arguments[0];
    if (!upsert || !ts.isObjectLiteralExpression(upsert)) return upsert !== undefined;
    const part = (key: string) => upsert.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === key)?.initializer;
    const set = part("set");
    const where = part("setWhere") ?? part("where");
    return set !== undefined && setsStatus(set) && !(where && builtGuards(where, { ...s.target, names: [...s.target.names, sqlName] }, rule.helpers));
  });
}
