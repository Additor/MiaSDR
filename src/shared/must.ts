/**
 * The value, or an error that names what was missing. For a value the code before it guarantees but the type cannot say, such
 * as a map filled for these very ids. `!` turns the check off instead, and the missing value then fails far from its cause.
 */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${what}, and there is none.`);
  return value;
}
