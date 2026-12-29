/**
 * A random id made in the browser: an idempotency key, or the id of an item not saved yet. `crypto.randomUUID` is missing on
 * a page served over plain HTTP, which a self-hosted install can be, so a random string backs it.
 */
export function randomId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}
