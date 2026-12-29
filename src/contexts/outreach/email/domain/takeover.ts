/**
 * Instant before which an unavailable mailbox counts as unable for longer than the takeover delay. The claim in
 * `drizzle-outreach-store.ts` holds the rule that uses it, as SQL: another mailbox may claim a due follow-up only when the
 * pinned one is gone or not connected, since its `unavailable_since` or, without that record, since the follow-up was due.
 */
export function takeoverCutoff(now: Date, afterHours: number): Date {
  return new Date(now.getTime() - afterHours * 60 * 60_000);
}
