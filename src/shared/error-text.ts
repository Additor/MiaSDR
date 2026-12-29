/**
 * The deepest `cause` of an error. Drizzle wraps a failed statement in an error whose message is "Failed query: <sql>\nparams:
 * <values>" and keeps the database's own message in `cause`.
 */
export function rootCause(error: unknown): unknown {
  let current = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const cause = (current as { cause?: unknown }).cause;
    if (!(cause instanceof Error)) break;
    current = cause;
  }
  return current;
}

/**
 * The text of a caught error, for a stored failure, a log line or an answer: the reason a person can act on, never the
 * statement or its values. `error.message` alone shows both when a query failed.
 */
export function errorText(error: unknown): string {
  const root = rootCause(error);
  // eslint-disable-next-line no-restricted-syntax -- this is `errorText` itself, after the query wrapper is off
  if (root instanceof Error) return root.message;
  return String(root);
}
