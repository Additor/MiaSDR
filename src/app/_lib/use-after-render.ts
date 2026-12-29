import { useCallback, useEffect, useState } from "react";

/**
 * Runs `work` once the state set beside it is on screen: to focus a field that state shows. Set the state, then call it, in the
 * same function. React puts both in one commit, however late that is, and a frame alone does not wait for it. A later call
 * replaces one that has not run, and nothing runs after the component is gone.
 */
export function useAfterRender(): (work: () => void) => void {
  const [next, setNext] = useState<{ work: () => void } | null>(null);
  useEffect(() => {
    if (!next) return;
    // The frame lets a menu or dialog that closes in the same commit give focus back first.
    const frame = requestAnimationFrame(next.work);
    return () => cancelAnimationFrame(frame);
  }, [next]);
  return useCallback((work) => setNext({ work }), []);
}
