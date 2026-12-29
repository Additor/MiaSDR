import { isWithinWorkingHours, type WorkingHours } from "./working-hours";
import { DAY_MS } from "@/shared/utc-day";

export const DEFAULT_GAP_MINUTES: [number, number] = [18, 24];
const GAP_BOUNDS = { min: 1, max: 240 };

/** Why a gap range is unusable, or null when it is valid. Both bounds are whole minutes, 1 to 240, and min <= max. */
export function sendGapProblem(lo: unknown, hi: unknown): string | null {
  if (typeof lo !== "number" || typeof hi !== "number" || !Number.isInteger(lo) || !Number.isInteger(hi)) {
    return "The gap is a whole number of minutes.";
  }
  if (lo < GAP_BOUNDS.min || hi > GAP_BOUNDS.max || hi < GAP_BOUNDS.min || lo > GAP_BOUNDS.max) {
    return `The gap is between ${GAP_BOUNDS.min} and ${GAP_BOUNDS.max} minutes.`;
  }
  if (lo > hi) return "The shortest gap cannot be longer than the longest.";
  return null;
}

export const DEFAULT_TAKEOVER_HOURS = 24;
const TAKEOVER_BOUNDS = { min: 1, max: 168 };

/** Why a takeover delay is unusable, or null when it is valid. Whole hours, 1 to 168 (one week). */
export function takeoverHoursProblem(hours: unknown): string | null {
  if (typeof hours !== "number" || !Number.isInteger(hours)) return "The takeover delay is a whole number of hours.";
  if (hours < TAKEOVER_BOUNDS.min || hours > TAKEOVER_BOUNDS.max) {
    return `The takeover delay is between ${TAKEOVER_BOUNDS.min} and ${TAKEOVER_BOUNDS.max} hours.`;
  }
  return null;
}

export const POSTAL_ADDRESS_MAX = 300;

/** Why a sender postal address is unusable, or null when it is valid. */
export function postalAddressProblem(address: string): string | null {
  if (address.trim() === "") return "Campaign email needs a postal address, so replace this one instead of clearing it.";
  if (address.trim().length > POSTAL_ADDRESS_MAX) return `Keep the postal address to ${POSTAL_ADDRESS_MAX} characters.`;
  return null;
}

/** The address campaign email carries in its footer, or null when the organization has not set one. */
export function senderPostalAddress(stored: Record<string, unknown> | null | undefined): string | null {
  const address = stored?.senderPostalAddress;
  return typeof address === "string" && address.trim() !== "" ? address.trim() : null;
}

/** The start check's refusal when real mail would go out without a postal address. */
export const NO_POSTAL_ADDRESS = "Add your postal address in Settings, Mailboxes, under Sending rules, before starting. CAN-SPAM requires one in commercial email.";

/** Per-organization email rules. Out-of-bound stored values fall back to the defaults. */
export function emailRules(stored: Record<string, unknown> | null | undefined): { sendGapMinutes: [number, number]; takeoverAfterHours: number } {
  const hours = stored?.takeoverAfterHours;
  const takeoverAfterHours = takeoverHoursProblem(hours) === null ? (hours as number) : DEFAULT_TAKEOVER_HOURS;
  const raw = stored?.sendGapMinutes;
  if (Array.isArray(raw) && raw.length === 2) {
    const [lo, hi] = raw.map(Number);
    if (sendGapProblem(lo, hi) === null) return { sendGapMinutes: [lo, hi], takeoverAfterHours };
  }
  return { sendGapMinutes: DEFAULT_GAP_MINUTES, takeoverAfterHours };
}

/** Uniform integer in [lo, hi]. `random` returns [0, 1). */
export function pickGapMinutes([lo, hi]: [number, number], random: () => number): number {
  return lo + Math.floor(random() * (hi - lo + 1));
}

export type MailboxBlock = "not_connected" | "throttled" | "outside_hours" | "daily_limit";

export interface MailboxState {
  status: string;
  nextSendAt: Date | null;
  dailySendLimit: number;
  /** Sends claimed since the start of the mailbox's local day. */
  sentToday: number;
  workingHours: WorkingHours;
}

/** Why a mailbox may not send right now, or null when it may. */
export function mailboxBlock(now: Date, mailbox: MailboxState): MailboxBlock | null {
  if (mailbox.status !== "connected") return "not_connected";
  if (mailbox.nextSendAt && mailbox.nextSendAt.getTime() > now.getTime()) return "throttled";
  if (!isWithinWorkingHours(now, mailbox.workingHours)) return "outside_hours";
  if (mailbox.sentToday >= mailbox.dailySendLimit) return "daily_limit";
  return null;
}

/**
 * Provider calls one campaign step may make, email and LinkedIn alike: the first try and two retries. The enrollment
 * holds the cap (`scheduleRetry` ends it at this attempt), so no claim query and no database rule repeats the number.
 */
export const MAX_SEND_ATTEMPTS = 3;
/** How long a reconciler leaves an unconfirmed send it could not settle before it looks again. */
export const UNCERTAIN_RECHECK_MINUTES = 30;
/** How long a mailbox waits after the provider said it is down or limiting us. */
export const PROVIDER_HOLD_MINUTES = 30;
/** How often a failed mailbox is tried again on its own. */
export const FAILED_MAILBOX_CHECK_MINUTES = 60;
/** Wait before retrying a definite failure: 15 minutes, then 30. */
export function retryDelayMinutes(attemptJustFailed: number): number {
  return 15 * attemptJustFailed;
}
/**
 * Why a reconciler settles an unresolved send as not sent: the provider has no trace of it after the grace period, or
 * the claim stopped (a crash, a deploy) before it rendered, so it never reached the provider. Both count the attempt:
 * a claim that broke on the way is still a try of this step, and the cap keeps a crash that repeats on one lead from
 * looping. The interruption gets its own reason, so the lead page says what happened.
 */
export type NotSentCause = "not_found" | "interrupted";
export const INTERRUPTED_BEFORE_PROVIDER = "The send stopped before it reached the provider.";

/** An unresolved send older than this is looked up in the mailbox instead of trusted. */
export const UNCERTAIN_AFTER_MINUTES = 10;
/** A send still missing from the mailbox after this long is treated as not sent. */
export const NOT_FOUND_GRACE_MINUTES = 30;

/** When a step is due that waits `waitDays` after the one before. */
export function dueAfterDays(from: Date, waitDays: number): Date {
  return new Date(from.getTime() + waitDays * DAY_MS);
}
