"use client";

import { usePageRefresh } from "@/app/_lib/use-polling";

/** Pages of a search arrive in the background, so a list that shows working searches refreshes itself this often. */
const ACTIVE_REFRESH_MS = 8_000;

/** Reads the server data again while a search on the page is working. */
export function useActiveRefresh(active: boolean) {
  usePageRefresh(active, { everyMs: ACTIVE_REFRESH_MS });
}
