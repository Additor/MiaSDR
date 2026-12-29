import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pageChannel } from "./page-channel";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("pageChannel", () => {
  it("reaches the listener until it lets go", () => {
    const channel = pageChannel<string>();
    const heard = vi.fn();
    const stop = channel.listen(heard);
    channel.send("a");
    stop();
    channel.send("b");
    expect(heard.mock.calls).toEqual([["a"]]);
  });

  it("drops a message nobody listens for", () => {
    const channel = pageChannel<string>();
    channel.send("a");
    const heard = vi.fn();
    channel.listen(heard);
    expect(heard).not.toHaveBeenCalled();
  });

  it("holds a message for a listener that hydrates in time, once", () => {
    const channel = pageChannel<string>({ holdMs: 5_000 });
    channel.send("a");
    vi.advanceTimersByTime(4_000);
    const heard = vi.fn();
    channel.listen(heard)();
    channel.listen(heard);
    expect(heard.mock.calls).toEqual([["a"]]);
  });

  it("forgets a held message after the hold", () => {
    const channel = pageChannel<string>({ holdMs: 5_000 });
    channel.send("a");
    vi.advanceTimersByTime(5_001);
    const heard = vi.fn();
    channel.listen(heard);
    expect(heard).not.toHaveBeenCalled();
  });
});
