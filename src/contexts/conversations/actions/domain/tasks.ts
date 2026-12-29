import { ValidationError } from "@/shared/errors";
import { canonicalTimeZone, instantInZone, isCalendarDay, isValidTimeZone } from "@/shared/time-zone";

/**
 * Pure task rules: input validation, due-date handling and who may change a task.
 * A due date is a calendar day. It is stored as the last instant of that day in the caller's
 * time zone, so a task due "today" turns overdue only after the day ends where the person works.
 */

export const MAX_TASK_NAME = 200;
export const MAX_TASK_DESCRIPTION = 4000;
export const MAX_NOTE_TITLE = 200;
export const MAX_NOTE_BODY = 10_000;

/** The last second of the calendar day `day` (YYYY-MM-DD) in `zone`, as a UTC instant. */
export function endOfDayInZone(day: string, zone: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ValidationError("Use a due date in the form YYYY-MM-DD.");
  if (!isCalendarDay(day)) throw new ValidationError("That due date does not exist.");
  if (!isValidTimeZone(zone)) throw new ValidationError("Unknown time zone.");
  const [y, m, d] = day.split("-").map(Number);
  return instantInZone(Date.UTC(y, m - 1, d, 23, 59, 59), zone);
}

export interface TaskInput {
  name: string;
  description: string | null;
  /** YYYY-MM-DD, or null for no due date. */
  dueDay: string | null;
  timeZone: string;
}

export function parseTaskInput(input: { name: string; description?: string | null; dueDay?: string | null; timeZone?: string | null }): TaskInput {
  const name = input.name.trim();
  if (name === "" || name.length > MAX_TASK_NAME) throw new ValidationError(`The task name must be 1 to ${MAX_TASK_NAME} characters.`);
  const description = input.description?.trim() || null;
  if (description && description.length > MAX_TASK_DESCRIPTION) throw new ValidationError(`The description is longer than ${MAX_TASK_DESCRIPTION} characters.`);
  const timeZone = canonicalTimeZone(input.timeZone?.trim() || "UTC");
  if (!timeZone) throw new ValidationError("Unknown time zone.");
  const dueDay = input.dueDay?.trim() || null;
  if (dueDay) endOfDayInZone(dueDay, timeZone);
  return { name, description, dueDay, timeZone };
}

export interface TaskActor {
  userId: string;
  role: string;
}

/** A member changes tasks they created or hold. Owners and admins change any task. */
export function canChangeTask(actor: TaskActor, isAdmin: boolean, task: { createdBy: string | null; assigneeId: string | null }): boolean {
  return isAdmin || task.createdBy === actor.userId || task.assigneeId === actor.userId;
}

/** A member edits or deletes only their own notes. Owners and admins change any note. */
export function canChangeNote(actor: TaskActor, isAdmin: boolean, note: { createdBy: string | null }): boolean {
  return isAdmin || note.createdBy === actor.userId;
}
