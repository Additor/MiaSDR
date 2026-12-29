import { countOf } from "@/shared/format-number";

/** One provider and action of a waterfall. Every step runs the same action, so the steps fill the same columns. */
export interface WaterfallStep {
  providerKey: string;
  actionKey: string;
}

/** The one line under the folded Options section: "Manual runs · reuses answers for 30 days · up to 2 credits a row". */
export function spendSummary(s: { autoRun: boolean; delay: string; reuseDays: string; maxCost?: string; maxCredits?: string; waitOnLimit?: boolean }): string {
  const parts = [s.autoRun ? "Runs automatically" : "Manual runs"];
  const delay = Math.floor(Number(s.delay) || 0);
  if (delay > 0) parts.push(`${delay} s between calls`);
  const reuse = Math.floor(Number(s.reuseDays) || 0);
  parts.push(reuse > 0 ? `reuses answers for ${countOf(reuse, "day")}` : "no reuse");
  if (s.maxCredits?.trim()) parts.push(`up to ${Number(s.maxCredits)} credits a row`);
  if (s.maxCost?.trim()) parts.push(`up to $${Number(s.maxCost)} a row`);
  if (s.waitOnLimit) parts.push("waits for rate limits");
  return parts.join(" · ");
}
