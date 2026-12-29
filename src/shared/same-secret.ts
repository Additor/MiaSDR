import { createHash, timingSafeEqual } from "node:crypto";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Whether a secret, a signature or a stored hash a request gave is the expected one, in constant time: `===` answers
 * sooner the earlier two strings differ, which lets a caller guess one character at a time. Both sides are hashed first,
 * so their lengths do not show either.
 */
export const sameSecret = (given: string, expected: string): boolean => timingSafeEqual(digest(given), digest(expected));
