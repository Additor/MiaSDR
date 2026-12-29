import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Draft } from "./server-draft";

/**
 * What `useLoad` and `usePolling` hand on to the plain functions they wrap. Vitest has no DOM here, so React is a stand-in that
 * runs an effect once and keeps its cleanup. How a screen behaves is for the browser specs.
 */
const cleanups: (() => void)[] = [];
const states: Array<{ value: unknown }> = [];
vi.mock("react", () => ({
  useState: (init: () => unknown) => {
    const cell = { value: init() };
    states.push(cell);
    return [cell.value, (next: unknown) => (cell.value = typeof next === "function" ? (next as (value: unknown) => unknown)(cell.value) : next)];
  },
  useCallback: (fn: unknown) => fn,
  useEffectEvent: (fn: unknown) => fn,
  useEffect: (effect: () => (() => void) | undefined) => {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

const unmount = () => cleanups.splice(0).forEach((cleanup) => cleanup());

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { visibilityState: "hidden", addEventListener: () => undefined, removeEventListener: () => undefined });
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useLoad", () => {
  it("drops an answer that comes after the component is gone", async () => {
    const { useLoad } = await import("./use-load");
    const show = vi.fn();
    let answer = () => {};
    useLoad(() => new Promise((resolve) => (answer = () => resolve(show))));
    await vi.advanceTimersByTimeAsync(0);
    unmount();
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(show).not.toHaveBeenCalled();
  });

  it("shows an answer while the component is there, and loads nothing while it is not active", async () => {
    const { useLoad } = await import("./use-load");
    const show = vi.fn();
    const idle = vi.fn(async () => null);
    useLoad(async () => show);
    useLoad(idle, { active: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(show).toHaveBeenCalledTimes(1);
    expect(idle).not.toHaveBeenCalled();
  });
});

describe("useServerDraft", () => {
  it("takes the text of the render that sent a save for saved, not what was typed while it ran", async () => {
    const { useServerDraft } = await import("./use-server-draft");
    const { isSettling } = await import("./server-draft");
    const sentFrom = useServerDraft("sent");
    const held = states.at(-1) as { value: Draft<string> };
    sentFrom.setValue("typed after");
    sentFrom.adoptNext();
    expect(held.value).toMatchObject({ value: "typed after", adopting: JSON.stringify("sent") });
    expect(isSettling(held.value)).toBe(false);
  });
});

describe("usePolling", () => {
  it("ticks in a hidden tab only with whenHidden, and stops with the component", async () => {
    const { usePolling } = await import("./use-polling");
    const [paused, going, off] = [vi.fn(), vi.fn(), vi.fn()];
    usePolling(paused, { active: true, everyMs: 100 });
    usePolling(going, { active: true, everyMs: 100, whenHidden: true });
    usePolling(off, { active: false, everyMs: 100, whenHidden: true });
    await vi.advanceTimersByTimeAsync(200);
    expect([paused, going, off].map((tick) => tick.mock.calls.length)).toEqual([0, 2, 0]);
    unmount();
    await vi.advanceTimersByTimeAsync(200);
    expect(going).toHaveBeenCalledTimes(2);
  });

  it("passes on its first wait and its limit", async () => {
    const { usePolling } = await import("./use-polling");
    const tick = vi.fn();
    const onLimit = vi.fn();
    usePolling(tick, { active: true, everyMs: 100, firstMs: 10, limitMs: 150, onLimit, whenHidden: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(tick).toHaveBeenCalledTimes(2);
    expect(onLimit).toHaveBeenCalledTimes(1);
  });
});
