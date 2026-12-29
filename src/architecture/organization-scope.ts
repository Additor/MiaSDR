import ts from "typescript";
import { blank, chainCall, dbStatements, isSqlTemplate, templateText, topLevel, type DbStatement, type TableNames } from "./db-statements";
import { walk } from "./source-ast";

/*
 * The scan behind organization-scope.test.ts: which statements on a table with an `organization_id` never filter by it.
 *
 * A statement is scoped when its conditions (WHERE, a join's ON, a CTE's WHERE) name the organization, or use a value that
 * comes from something scoped: a constant, a helper of the same file, or a row that an earlier scoped statement read
 * (`eq(messages.threadId, thread.id)` after `thread` was read with the filter). A column the statement only selects or
 * sets does not count, nor does a join of two organization columns, which ties two tables to each other and to no caller.
 * The ON of a left join does not count: the join empties its own columns and keeps every row of the other tables.
 * An insert's does not count either. A worker's own claim (`heldBy`, `ownClaim`) passes too. Inserts are left out, because `organization_id` is NOT NULL and `tsc` asks for it.
 */

/** Conditions that match only the row a worker claimed itself: the claim query already picked it, and no id from a caller is in play. */
const OWN_CLAIM = /\b(?:heldBy|heldSince|ownClaim|readAttempt)\(/;

const ORGANIZATION = /\borganization_id\b|\borganizationId\b|\borgId\b|\borganization\b/;

interface Origin {
  /** The block, function or file the name is visible in. */
  scope: ts.Node;
  /** What the name is made from, or null for a parameter whose value the file does not show. */
  from: ts.Node | null;
}

/** What each local name of a file is made from: a constant's initializer, a function's body, a loop's list, a callback's receiver. */
function originsOf(ast: ts.SourceFile): Map<string, Origin[]> {
  const origins = new Map<string, Origin[]>();
  const add = (name: ts.Node, scope: ts.Node, from: ts.Node | null) =>
    walk(name, (n) => {
      if (ts.isIdentifier(n)) origins.set(n.text, [...(origins.get(n.text) ?? []), { scope, from }]);
    });
  const blockOf = (node: ts.Node): ts.Node => {
    for (let n = node.parent; ; n = n.parent) if (ts.isBlock(n) || ts.isSourceFile(n) || ts.isCaseClause(n)) return n;
  };
  walk(ast, (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) add(node.name, blockOf(node), node.initializer);
    if (ts.isFunctionDeclaration(node) && node.name && node.body) add(node.name, blockOf(node), node.body);
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) add(node.initializer.declarations[0].name, node, node.expression);
    if (ts.isFunctionLike(node)) {
      const call = ts.isCallExpression(node.parent) && ts.isPropertyAccessExpression(node.parent.expression) && /^(map|flatMap|filter|forEach|find|some|every)$/.test(node.parent.expression.name.text) ? node.parent.expression.expression : null;
      for (const parameter of node.parameters) add(parameter.name, node, call);
    }
  });
  return origins;
}

/** The origins of `name` in the innermost scope that declares it. */
function originOf(name: ts.Identifier, origins: ReadonlyMap<string, Origin[]>): ts.Node[] {
  const visible = (origins.get(name.text) ?? []).filter((o) => o.scope.pos <= name.pos && name.end <= o.scope.end);
  const innermost = Math.min(...visible.map((o) => o.scope.end - o.scope.pos));
  return visible.filter((o) => o.scope.end - o.scope.pos === innermost).flatMap((o) => o.from ?? []);
}

/** What `x.id` reads of the object literal `x` holds: that one property. An organization beside the id filters nothing. */
function readPart(name: ts.Identifier, from: ts.Node): ts.Node {
  const access = name.parent;
  if (!ts.isObjectLiteralExpression(from) || !ts.isPropertyAccessExpression(access) || access.expression !== name) return from;
  const property = from.properties.find((p) => p.name?.getText() === access.name.text);
  if (property && ts.isPropertyAssignment(property)) return property.initializer;
  return property ?? from;
}

/** The parts of a statement that decide which rows it touches: the arguments of `where` and of an inner join, or the SQL of `filteringText`. */
function conditionsOf(statement: DbStatement): ts.Node[] {
  if (statement.raw) return [statement.node];
  const found: ts.Node[] = [];
  const where = chainCall(statement.node, "where");
  if (where) found.push(...where.arguments);
  walk(statement.node, (n) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(?:inner|right|cross)Join/.test(n.expression.name.text)) found.push(...n.arguments.slice(1));
  });
  return found;
}

// An `id` is one side of a pair too: `organizations.id = deals.organization_id` ties the same two rows.
const DRIZZLE_COLUMN = String.raw`(?:\w+\.)?(\w+)\.(?:organizationId|id)\b`;
const RAW_COLUMN = String.raw`(?:\$\{\s*${DRIZZLE_COLUMN}\s*\}|(?:"?(\w+)"?\.)?"?(?:organization_id|id)\b"?)`;
const TIED = [new RegExp(String.raw`\beq\(\s*${DRIZZLE_COLUMN}\s*,\s*${DRIZZLE_COLUMN}\s*,?\s*\)`, "g"), new RegExp(String.raw`${RAW_COLUMN}\s*=\s*${RAW_COLUMN}`, "g")];

/**
 * `text` without the pairs of organization columns of the statement's `own` tables: `eq(people.organizationId, deals.organizationId)`.
 * A pair with a side that is no table (`actor.organizationId`) is a filter. One with a table from outside ties a subquery to
 * the row of the statement around it, which is checked itself. Both stay.
 */
const withoutTies = (text: string, own: ReadonlySet<string>) =>
  TIED.reduce((rest, pair) => rest.replace(pair, (whole, ...groups: unknown[]) => (groups.slice(0, groups.findIndex((g) => typeof g === "number")).every((name) => name === undefined || own.has(name as string)) ? "" : whole)), text);

/**
 * The SQL that decides which rows a raw statement touches: from its first `where` or `on`, without its left joins and without
 * the subqueries of its select list. Those shape a row's columns, whatever row it is. The rest is blank, at its old position.
 */
function filteringText(text: string): string {
  let kept = text;
  const drop = (from: number, to: number) => (kept = kept.slice(0, from) + blank(kept.slice(from, to)) + kept.slice(to));
  for (;;) {
    const top = topLevel(kept);
    const join = /\bleft\s+(?:outer\s+)?join\b/i.exec(top);
    // A fragment that is a left join itself has its own subquery to check.
    if (!join || /^[`\s]*$/.test(top.slice(0, join.index))) break;
    const after = join.index + join[0].length;
    const next = top.slice(after).search(/\b(?:(?:inner|cross|right|left|full)\s+(?:outer\s+)?join|join|where|group\s+by|order\s+by|limit|union|for\s+(?:update|share|no))\b/i);
    drop(join.index, next < 0 ? kept.length : after + next);
  }
  const top = topLevel(kept);
  if (/^[`\s]*select\b/i.test(top)) drop(0, Math.max(top.search(/\bfrom\b/i), 0));
  drop(0, Math.max(kept.search(/\b(?:where|on)\b/i), 0));
  return kept;
}

function namesOrganization(node: ts.Node, own: ReadonlySet<string>): boolean {
  if (OWN_CLAIM.test(node.getText())) return true;
  if (!isSqlTemplate(node)) return ORGANIZATION.test(withoutTies(node.getText(), own));
  return ORGANIZATION.test(withoutTies(filteringText(templateText(node)), own));
}

/** The select, update and delete statements of a file on a `scoped` table that no organization filter reaches. */
export function unscopedStatements(file: string, text: string | undefined, names: TableNames, scoped: ReadonlySet<string>): DbStatement[] {
  const statements = dbStatements(file, text, names).flatMap((s) => {
    if (s.kind === "insert") return [];
    // A select that starts at a table without an organization (`users`) still reads the scoped tables it joins.
    const target = scoped.has(s.target.binding) || s.kind !== "select" ? s.target : s.tables.find((table) => scoped.has(table.binding));
    return target && scoped.has(target.binding) ? [{ ...s, target }] : [];
  });
  if (statements.length === 0) return [];
  const ast = statements[0].node.getSourceFile();
  const origins = originsOf(ast);
  const reaches = (node: ts.Node, own: ReadonlySet<string>, seen: Set<ts.Node>): boolean => {
    if (seen.has(node)) return false;
    seen.add(node);
    if (namesOrganization(node, own)) return true;
    let hit = false;
    const filter = isSqlTemplate(node) ? { text: filteringText(templateText(node)), start: node.template.getStart() } : null;
    walk(node, (n) => {
      // A value in the select list, a left join or a `set` of a raw statement filters nothing.
      if (filter && ts.isIdentifier(n) && n.getStart() >= filter.start && filter.text[n.getStart() - filter.start] === " ") return;
      // `x` in `row.x` and in `{ x: 1 }` is a key, not a use of the local `x`.
      if (hit || !ts.isIdentifier(n) || (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) || (ts.isPropertyAssignment(n.parent) && n.parent.name === n)) return;
      hit = originOf(n, origins).some((from) => reaches(readPart(n, from), own, seen));
    });
    return hit;
  };
  return statements.filter((s) => {
    const own = new Set(s.tables.flatMap((table) => table.names).map((name) => name.split(".").at(-1) ?? name));
    return !conditionsOf(s).some((condition) => reaches(condition, own, new Set()));
  });
}
