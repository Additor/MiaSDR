import { useRouter } from "next/navigation";
import { useEffect, useEffectEvent } from "react";
import { startPolling, type PollingOptions } from "./polling";

/** How often a page refreshes while the server works on something it shows. */
export const PAGE_REFRESH_MS = 3_000;

interface UsePollingOptions extends Pick<PollingOptions, "firstMs" | "limitMs" | "onLimit" | "whenHidden"> {
  active: boolean;
  everyMs: number;
}

/**
 * Calls `tick` every `everyMs` while `active` (the rules are `startPolling`'s). `tick` and `everyMs` may change on every
 * render: the next tick uses the latest ones, and the poll does not start over.
 */
export function usePolling(tick: PollingOptions["tick"], { active, everyMs, firstMs, limitMs, onLimit, whenHidden }: UsePollingOptions): void {
  const onTick = useEffectEvent(tick);
  const interval = useEffectEvent(() => everyMs);
  const atLimit = useEffectEvent(() => onLimit?.());
  useEffect(() => {
    if (!active) return;
    return startPolling({ tick: (live) => onTick(live), everyMs: () => interval(), onLimit: () => atLimit(), firstMs, limitMs, whenHidden });
  }, [active, firstMs, limitMs, whenHidden]);
}

/** Reads the page's server data again every `everyMs` while `active`, for work that runs on the server. */
export function usePageRefresh(active: boolean, { everyMs = PAGE_REFRESH_MS, limitMs, onLimit }: { everyMs?: number; limitMs?: number; onLimit?: () => void } = {}): void {
  const router = useRouter();
  usePolling(() => router.refresh(), { active, everyMs, limitMs, onLimit });
}
