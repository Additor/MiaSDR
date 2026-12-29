/**
 * Send attempts that use up a daily limit: the provider got the message, or may have. The LinkedIn account limit counts them
 * here, and conversations counts them against an agent's limit (`ATTEMPT_COUNTED` in its send-attempt-status), so the list
 * sits in the lower of the two contexts.
 */
export const COUNTED_SEND_STATUSES = ["sending", "sent", "delivery_uncertain", "reconciled"] as const;
