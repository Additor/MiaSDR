import { sql, type SQL } from "drizzle-orm";

const NAME = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?$/;
/**
 * A table alias or a column the code names (`p`, `p.email`), for a fragment that several queries share. Anything else
 * throws, so a value never reaches the text of a statement: a value goes in as `${value}`, which binds it.
 */
export const sqlName = (name: string): SQL => {
  if (!NAME.test(name)) throw new Error(`Not a name in SQL: ${name}`);
  return sql.raw(name);
};

/** `(a, b, c)` as bound parameters: an `in` list for raw SQL built from a domain constant instead of a copied literal. */
export const sqlValues = (values: readonly string[]): SQL => sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;

/** `(a::uuid, b::uuid)` as bound parameters: an `in` list of ids for raw SQL. */
export const uuidList = (ids: readonly string[]): SQL => sql`(${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`;

/** `column in ('a', 'b')` with literals, for a CHECK constraint: DDL cannot take bind parameters. Values are compile-time constants. */
export const inList = (column: unknown, values: readonly string[]): SQL =>
  sql`${column} in (${sql.raw(values.map((v) => `'${v.replace(/'/g, "''")}'`).join(", "))})`;

/**
 * The rows of a raw `db.execute`, typed by the columns the statement selects. The driver returns an array-like result. A type
 * with no names (`Record<string, unknown>`, under any alias) does not compile, because it moves the casts to every reader.
 */
export const rowsOf = <T>(result: string extends keyof T ? never : unknown) => result as T[];
