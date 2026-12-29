import { useCallback, useEffect, useState } from "react";
import { latestCall } from "./latest-call";

/**
 * Reads data and returns the function that puts the answer on screen, or null when there is nothing to show. `useLoad` runs
 * that function only while no newer load began and the component still wants the answer, so a slow answer never replaces a
 * newer one. Set state from the returned function; before the first `await` only a busy flag belongs in the loader itself.
 */
export type Load = () => Promise<(() => void) | null>;

/**
 * Loads a client screen's data: once the component is on screen, again when `load` changes, and when the returned function is
 * called. Keep `load` in `useCallback`. `delayMs` waits for typing to stop. `again` is a value whose change loads again
 * without `load` reading it. While `active` is false nothing loads by itself.
 */
export function useLoad(load: Load, { active = true, delayMs = 0, again }: { active?: boolean; delayMs?: number; again?: string | number } = {}): () => Promise<void> {
  const [calls] = useState(latestCall);
  const reload = useCallback(() => calls.run(load), [load, calls]);
  useEffect(() => {
    if (!active) return;
    // From a timer, so the effect itself sets no state and a quick change of `load` sends one request.
    const timer = setTimeout(() => void reload(), delayMs);
    return () => {
      clearTimeout(timer);
      calls.cancel();
    };
  }, [active, reload, delayMs, again, calls]);
  return reload;
}
