/** A record with one entry per key, typed by the keys: `Object.fromEntries` answers `{ [k: string]: V }` and forgets them. */
export function recordOf<K extends string, V>(keys: readonly K[], value: (key: K) => V): Record<K, V> {
  return Object.fromEntries(keys.map((key) => [key, value(key)])) as Record<K, V>;
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A value of an outside answer as a record. Anything else is an empty one, so a missing part reads as undefined. */
export const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
