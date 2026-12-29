import { describe, expect, it } from "vitest";
import { takeoverCutoff } from "./takeover";
import { emailRules, takeoverHoursProblem } from "../../domain/send-policy";
import { resolveThreading } from "./threading";

describe("takeoverCutoff", () => {
  it("lies the delay before now", () => {
    expect(takeoverCutoff(new Date("2026-03-10T12:00:00Z"), 2).toISOString()).toBe("2026-03-10T10:00:00.000Z");
  });
});

describe("takeover delay setting", () => {
  it("validates whole hours from 1 to 168", () => {
    expect(takeoverHoursProblem(1)).toBeNull();
    expect(takeoverHoursProblem(168)).toBeNull();
    expect(takeoverHoursProblem(0)).not.toBeNull();
    expect(takeoverHoursProblem(169)).not.toBeNull();
    expect(takeoverHoursProblem(1.5)).not.toBeNull();
    expect(takeoverHoursProblem("24")).not.toBeNull();
  });

  it("defaults to 24 and ignores invalid stored values", () => {
    expect(emailRules(null).takeoverAfterHours).toBe(24);
    expect(emailRules({ takeoverAfterHours: 48 }).takeoverAfterHours).toBe(48);
    expect(emailRules({ takeoverAfterHours: 999 }).takeoverAfterHours).toBe(24);
    expect(emailRules({ sendGapMinutes: [5, 9], takeoverAfterHours: 6 })).toEqual({ sendGapMinutes: [5, 9], takeoverAfterHours: 6 });
  });
});

describe("threading after a takeover", () => {
  it("keeps the subject but drops thread fields when earlier sends belong to another mailbox", () => {
    const t = resolveThreading("", [{ subject: "Hello", rfcMessageId: null, providerThreadId: null }]);
    expect(t).toEqual({ subject: "Re: Hello", inReplyTo: null, references: [], providerThreadId: null });
  });
});
