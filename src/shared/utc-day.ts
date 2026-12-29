/** A day of 24 hours, for a span or a count in UTC. A calendar day in a zone can be 23 or 25 hours: use `./time-zone.ts`. */
export const DAY_MS = 86_400_000;

/** Start of the UTC day that contains `now`, the day the daily agent limits count. */
export function utcDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}
