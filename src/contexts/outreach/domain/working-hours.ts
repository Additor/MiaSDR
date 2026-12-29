import { calendarDayInZone, startOfDayInZone, wallClock } from "@/shared/time-zone";

export interface TimeWindow {
  /** HH:mm, 24-hour. */
  start: string;
  end: string;
}

export interface WorkingHours {
  timeZone: string;
  /** Keyed 0 (Sunday) to 6 (Saturday). A missing or empty day means no sending. An end at or before the start runs past midnight. */
  days: Record<string, TimeWindow[]>;
}

/** Monday to Friday, 09:00 to 18:00 in the given zone. */
export function defaultWorkingHours(timeZone: string): WorkingHours {
  const window = [{ start: "09:00", end: "18:00" }];
  return { timeZone, days: { "1": window, "2": window, "3": window, "4": window, "5": window } };
}

export { isValidTimeZone } from "@/shared/time-zone";

/** The instant the local calendar day containing `now` began in `timeZone`. */
export function startOfLocalDay(now: Date, timeZone: string): Date {
  return startOfDayInZone(calendarDayInZone(now, timeZone), timeZone);
}

function minutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

export function isWithinWorkingHours(now: Date, hours: WorkingHours): boolean {
  const p = wallClock(now, hours.timeZone);
  const current = p.hour * 60 + p.minute;

  for (const window of hours.days[String(p.weekday)] ?? []) {
    const start = minutes(window.start);
    const end = minutes(window.end);
    if (end > start ? current >= start && current < end : current >= start) return true;
  }
  // An overnight window that began yesterday is still open until its end.
  for (const window of hours.days[String((p.weekday + 6) % 7)] ?? []) {
    const start = minutes(window.start);
    const end = minutes(window.end);
    if (end <= start && current < end) return true;
  }
  return false;
}
