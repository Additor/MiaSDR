"use client";

import { usePageRefresh } from "@/app/_lib/use-polling";

/** Refreshes the page while a fit check runs on the server, so its verdict shows when it lands. */
export function FitRefresh() {
  usePageRefresh(true);
  return null;
}
