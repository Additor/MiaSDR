import { calendarDayInZone, isValidTimeZone } from "@/shared/time-zone";

/**
 * The calendar day (yyyy-mm-dd) that `now` falls on in `timeZone`. An unknown
 * or empty zone falls back to UTC. Intl applies the zone's DST rules, so a
 * 23 or 25 hour day is still one day.
 */
export function localDay(now: Date, timeZone: string | null | undefined): string {
  return calendarDayInZone(now, timeZone && isValidTimeZone(timeZone) ? timeZone : "UTC");
}
