import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** React as far as this hook sees it: a set state reaches the screen only when the test commits. */
let state: unknown;
let cleanup: (() => void) | undefined;
let effect: () => (() => void) | undefined = () => undefined;
vi.mock("react", () => ({
  useState: () => [state, (next: unknown) => (state = next)],
  useCallback: (fn: unknown) => fn,
  useEffect: (run: typeof effect) => (effect = run),
}));

const frames = new Map<number, () => void>();
const paint = () => {
  const due = [...frames.values()];
  frames.clear();
  due.forEach((run) => run());
};

beforeEach(() => {
  state = null;
  cleanup = undefined;
  frames.clear();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => (frames.set(++id, run), id));
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => frames.delete(frame));
});
afterEach(() => void vi.unstubAllGlobals());

async function mount() {
  const { useAfterRender } = await import("./use-after-render");
  const Screen = () => useAfterRender();
  const commit = () => {
    const afterRender = Screen();
    cleanup?.();
    cleanup = effect();
    return afterRender;
  };
  return { afterRender: commit(), commit };
}

it("waits for the commit, however many frames pass before it", async () => {
  const { afterRender, commit } = await mount();
  const work = vi.fn();
  afterRender(work);
  paint();
  paint();
  expect(work).not.toHaveBeenCalled();
  commit();
  paint();
  paint();
  expect(work).toHaveBeenCalledTimes(1);
});

it("drops work that a later call replaced, and work left when the component goes", async () => {
  const { afterRender, commit } = await mount();
  const [first, second] = [vi.fn(), vi.fn()];
  afterRender(first);
  commit();
  afterRender(second);
  commit();
  cleanup?.();
  paint();
  expect(first).not.toHaveBeenCalled();
  expect(second).not.toHaveBeenCalled();
});
