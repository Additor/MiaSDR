/**
 * Lets one component ask another on the same page for something, when neither renders the other: a typed function call in
 * place of a `window` event. Declare the channel next to the component that listens. `holdMs` keeps a message sent before the
 * listener hydrated; past that the person has moved on, and acting on it would surprise them.
 */
export function pageChannel<T = void>({ holdMs = 0 }: { holdMs?: number } = {}) {
  const listeners = new Set<(message: T) => void>();
  let held: { message: T; at: number } | null = null;
  return {
    send(message: T): void {
      if (listeners.size === 0) held = holdMs > 0 ? { message, at: Date.now() } : null;
      for (const listener of listeners) listener(message);
    },
    /** Returns the cleanup, so an effect can return it. */
    listen(listener: (message: T) => void): () => void {
      listeners.add(listener);
      if (held && Date.now() - held.at <= holdMs) listener(held.message);
      held = null;
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
