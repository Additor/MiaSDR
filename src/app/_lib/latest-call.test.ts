import { describe, expect, it } from "vitest";
import { latestCall } from "./latest-call";

describe("latestCall", () => {
  it("lets only the newest call write, whatever order the answers come in", () => {
    const calls = latestCall();
    const first = calls.begin();
    expect(first()).toBe(true);
    const second = calls.begin();
    expect([first(), second()]).toEqual([false, true]);
  });

  it("leaves no call the latest after a cancel", () => {
    const calls = latestCall();
    const call = calls.begin();
    calls.cancel();
    expect(call()).toBe(false);
    expect(calls.begin()()).toBe(true);
  });
});

describe("latestCall().run", () => {
  /** A read whose answer waits until the test gives it. */
  const held = () => {
    let answer!: (show: (() => void) | null) => void;
    const read = () => new Promise<(() => void) | null>((resolve) => (answer = resolve));
    return { read, answer: (show: (() => void) | null) => answer(show) };
  };

  it("shows the newest answer only, though an older one arrives last", async () => {
    const calls = latestCall();
    const shown: string[] = [];
    const [first, second] = [held(), held()];
    const runs = [calls.run(first.read), calls.run(second.read)];
    second.answer(() => shown.push("second"));
    first.answer(() => shown.push("first"));
    await Promise.all(runs);
    expect(shown).toEqual(["second"]);
  });

  it("shows nothing after a cancel, and takes null for nothing to show", async () => {
    const calls = latestCall();
    const shown: string[] = [];
    const late = held();
    const run = calls.run(late.read);
    calls.cancel();
    late.answer(() => shown.push("late"));
    await run;
    await calls.run(async () => null);
    expect(shown).toEqual([]);
  });
});
