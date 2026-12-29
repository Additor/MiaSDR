/**
 * Browsers report time zones by ICU's ids, and ICU still uses a few old names ("Asia/Calcutta",
 * "Europe/Kiev") that tzdata keeps only as backward links. PostgreSQL resolves AT TIME ZONE against its own
 * tzdata, and builds without the backward links (Debian moved them to tzdata-legacy) reject those names.
 * Every zone is mapped to its current IANA name before it is stored or reaches SQL.
 */

/** ICU's legacy ids that differ from the current IANA name . */
export const LEGACY_ZONE_ALIASES: Readonly<Record<string, string>> = {
  "Africa/Asmera": "Africa/Asmara",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Catamarca": "America/Argentina/Catamarca",
  "America/Coral_Harbour": "America/Atikokan",
  "America/Cordoba": "America/Argentina/Cordoba",
  "America/Godthab": "America/Nuuk",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Jujuy": "America/Argentina/Jujuy",
  "America/Louisville": "America/Kentucky/Louisville",
  "America/Mendoza": "America/Argentina/Mendoza",
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Europe/Kiev": "Europe/Kyiv",
  "Pacific/Enderbury": "Pacific/Kanton",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
};

/**
 * The current IANA name of a zone the runtime knows (case folded, legacy ids mapped), or null when the zone is
 * unknown. The result is safe to store and to hand to PostgreSQL.
 */
export function canonicalTimeZone(zone: string | null | undefined): string | null {
  if (!zone) return null;
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  return LEGACY_ZONE_ALIASES[resolved] ?? resolved;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar day written YYYY-MM-DD. 2026-02-31 is not one. */
export function isCalendarDay(day: string): boolean {
  const m = DAY.exec(day);
  if (!m) return false;
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return date.getUTCFullYear() === Number(m[1]) && date.getUTCMonth() === Number(m[2]) - 1 && date.getUTCDate() === Number(m[3]);
}

/** The calendar day `delta` days from `day` (YYYY-MM-DD). Calendar arithmetic, so a 23 or 25 hour day counts as one day. */
export function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

/** What a clock on the wall in one zone shows. */
export interface WallClock {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday. */
  weekday: number;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** A formatter takes far longer to build than to use, and the send loop reads the clock for every mailbox. */
const clocks = new Map<string, Intl.DateTimeFormat>();

/** The wall clock in `zone` at `at`. Every zone calculation in the app reads the clock here. `zone` must be one the runtime knows. */
export function wallClock(at: Date, zone: string): WallClock {
  let clock = clocks.get(zone);
  if (!clock) {
    clock = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", weekday: "short" });
    clocks.set(zone, clock);
  }
  const parts = Object.fromEntries(clock.formatToParts(at).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAYS.indexOf(parts.weekday),
  };
}

/** The calendar day (YYYY-MM-DD) that `at` falls on in `zone`. */
export function calendarDayInZone(at: Date, zone: string): string {
  const { year, month, day } = wallClock(at, zone);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** How far `zone` is ahead of UTC at `at`, in milliseconds. */
export function zoneOffsetMs(at: Date, zone: string): number {
  const c = wallClock(at, zone);
  return Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute, c.second) - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant a clock in `zone` shows the time that `wall` holds as if it were UTC. Two passes settle the offset across a daylight-saving change. */
export function instantInZone(wall: number, zone: string): Date {
  const near = wall - zoneOffsetMs(new Date(wall), zone);
  return new Date(wall - zoneOffsetMs(new Date(near), zone));
}

/**
 * The instant the calendar day `day` (YYYY-MM-DD) begins in `zone`. `day` must be a real day and `zone` a zone the runtime
 * knows; callers check both first. A day that starts in a gap (a zone that skips midnight) starts at the first valid instant.
 */
export function startOfDayInZone(day: string, zone: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return instantInZone(Date.UTC(y, m - 1, d), zone);
}

/** True when `Intl` accepts the zone id. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}
