"use client";

import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { useLoad } from "@/app/_lib/use-load";
import { usePolling } from "@/app/_lib/use-polling";
import { DRAFT_POLL_INTERVAL_MS, initialWatch, isWatching, observe, type WatchSnapshot } from "../_lib/draft-watch";

/**
 * Refreshes the server data every 3 s (up to 45 s) while a draft job waits or runs, so the new draft appears without a
 * reload. The reply card shows "Drafting…"; this announces it once, in a live region that is always in the page.
 */
export function DraftWatch(snapshot: WatchSnapshot) {
  const router = useRouter();
  const { contextVersion, draftStatus, workflowState, drafting } = snapshot;
  const [state, setState] = useState(() => initialWatch(snapshot, Date.now()));
  const [now, setNow] = useState(() => Date.now());

  // Fresh server data arrived (the reply panel refreshed the page). Read the clock in a callback, not in render.
  const observeNow = useCallback(async () => () => {
    const at = Date.now();
    setNow(at);
    setState((prev) => observe(prev, { contextVersion, draftStatus, workflowState, drafting }, at));
  }, [contextVersion, draftStatus, workflowState, drafting]);
  useLoad(observeNow);

  const watching = isWatching(state, { contextVersion, draftStatus, workflowState, drafting }, now);

  usePolling(
    () => {
      setNow(Date.now());
      router.refresh();
    },
    { active: watching, everyMs: DRAFT_POLL_INTERVAL_MS },
  );

  return (
    <p role="status" className="sr-only" data-slot="draft-watch">
      {watching ? "Drafting a reply…" : ""}
    </p>
  );
}
