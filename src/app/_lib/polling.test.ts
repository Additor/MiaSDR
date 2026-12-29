import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startPolling, type PageVisibility } from "./polling";

/** A tab whose visibility the test sets. */
function tab(state: DocumentVisibilityState = "visible") {
  const listeners = new Set<() => void>();
  const page = {
    visibilityState: state,
    addEventListener: (_: string, listener: () => void) => void listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => void listeners.delete(listener),
  };
  return {
    page: page as unknown as PageVisibility,
    listeners,
    set(next: DocumentVisibilityState) {
      page.visibilityState = next;
      for (const listener of listeners) listener();
    },
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("startPolling", () => {
  it("ticks every interval until it is stopped", async () => {
    const tick = vi.fn();
    const stop = startPolling({ tick, everyMs: () => 100, page: tab().page });
    await vi.advanceTimersByTimeAsync(350);
    expect(tick).toHaveBeenCalledTimes(3);
    stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(tick).toHaveBeenCalledTimes(3);
  });

  it("starts a tick only after the one before it finished", async () => {
    let finish = () => {};
    const tick = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    startPolling({ tick, everyMs: () => 100, page: tab().page });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tick).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("tells a running tick that the poll stopped, and starts no other", async () => {
    let live = () => true;
    let finish = () => {};
    const tick = vi.fn((isLive: () => boolean) => {
      live = isLive;
      return new Promise<void>((resolve) => (finish = resolve));
    });
    const stop = startPolling({ tick, everyMs: () => 100, page: tab().page });
    await vi.advanceTimersByTimeAsync(100);
    expect(live()).toBe(true);
    stop();
    expect(live()).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(500);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("goes on after a tick that failed, and leaves the error for the page to report", async () => {
    const vitest = process.listeners("unhandledRejection");
    const reported: unknown[] = [];
    process.removeAllListeners("unhandledRejection").on("unhandledRejection", (error) => reported.push(error));
    try {
      const failure = new Error("The read failed.");
      const tick = vi.fn().mockRejectedValueOnce(failure);
      const stop = startPolling({ tick, everyMs: () => 100, page: tab().page });
      await vi.advanceTimersByTimeAsync(250);
      stop();
      expect(tick).toHaveBeenCalledTimes(2);
      expect(reported).toEqual([failure]);
    } finally {
      process.removeAllListeners("unhandledRejection");
      for (const listener of vitest) process.on("unhandledRejection", listener);
    }
  });

  it("skips a hidden tab and ticks at once when it shows again", async () => {
    const tick = vi.fn();
    const { page, set } = tab("hidden");
    startPolling({ tick, everyMs: () => 100, page });
    await vi.advanceTimersByTimeAsync(500);
    expect(tick).not.toHaveBeenCalled();
    set("visible");
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("starts no second tick when the tab shows again while one runs", async () => {
    let finish = () => {};
    const tick = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const { page, set } = tab();
    startPolling({ tick, everyMs: () => 100, page });
    await vi.advanceTimersByTimeAsync(100);
    set("hidden");
    set("visible");
    expect(tick).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("keeps ticking in a hidden tab when asked to", async () => {
    const tick = vi.fn();
    startPolling({ tick, everyMs: () => 100, whenHidden: true, page: tab("hidden").page });
    await vi.advanceTimersByTimeAsync(200);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("ends at its limit, says so once and lets go of the page", async () => {
    const tick = vi.fn();
    const onLimit = vi.fn();
    const { page, set, listeners } = tab();
    startPolling({ tick, everyMs: () => 100, limitMs: 250, onLimit, page });
    await vi.advanceTimersByTimeAsync(1_000);
    set("visible");
    expect(tick).toHaveBeenCalledTimes(2);
    expect(onLimit).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it("asks for the wait each time, after its own first wait", async () => {
    const tick = vi.fn();
    let every = 100;
    startPolling({ tick, everyMs: () => every, firstMs: 10, page: tab().page });
    await vi.advanceTimersByTimeAsync(10);
    expect(tick).toHaveBeenCalledTimes(1);
    every = 1_000;
    await vi.advanceTimersByTimeAsync(100);
    expect(tick).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(900);
    expect(tick).toHaveBeenCalledTimes(2);
  });
});
