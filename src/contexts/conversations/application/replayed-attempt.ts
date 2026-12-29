import type { AttemptRow } from "./reply-ports";

/** What a repeated idempotency key answers: how the first attempt went, on either channel. */
export function replayedAttempt(attempt: AttemptRow) {
  switch (attempt.status) {
    case "sent":
    case "reconciled":
      return { status: "sent", attemptId: attempt.id, replayed: true } as const;
    case "delivery_uncertain":
      return { status: "delivery_uncertain", attemptId: attempt.id, replayed: true, error: attempt.error } as const;
    case "failed":
      return { status: "failed", attemptId: attempt.id, replayed: true, error: attempt.error ?? "The send failed." } as const;
    default:
      return { status: "in_progress", attemptId: attempt.id, replayed: true } as const;
  }
}
