/** The part of `document` a poll reads, so a test can pass its own. */
export type PageVisibility = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;

export interface PollingOptions {
  /** One read. It gets `live`, which turns false once the poll stopped: check it after every `await`. */
  tick: (live: () => boolean) => unknown;
  /** The wait before each tick, asked again every time, so a busy screen can poll faster. */
  everyMs: () => number;
  /** The wait before the first tick, when it differs. */
  firstMs?: number;
  /** The poll ends after this long and calls `onLimit`. */
  limitMs?: number;
  onLimit?: () => void;
  /** Keep ticking in a hidden tab, for work that finishes in another tab. */
  whenHidden?: boolean;
  page?: PageVisibility;
}

/**
 * Runs `tick` again and again until the returned function is called. A tick starts only after the one before it finished, a
 * hidden tab skips its ticks, and a tab that shows again ticks at once. Components use `usePolling` or `usePageRefresh`.
 */
export function startPolling({ tick, everyMs, firstMs, limitMs, onLimit, whenHidden = false, page = document }: PollingOptions): () => void {
  const started = Date.now();
  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const live = () => !stopped;
  function wait(ms: number) {
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(() => void run(), ms);
  }
  async function run() {
    if (stopped || running) return;
    if (limitMs !== undefined && Date.now() - started >= limitMs) {
      stop();
      onLimit?.();
      return;
    }
    if (!whenHidden && page.visibilityState !== "visible") return wait(everyMs());
    running = true;
    try {
      await tick(live);
    } finally {
      running = false;
      wait(everyMs());
    }
  }
  const onVisible = () => {
    if (!whenHidden && page.visibilityState === "visible") void run();
  };
  function stop() {
    stopped = true;
    clearTimeout(timer);
    page.removeEventListener("visibilitychange", onVisible);
  }

  page.addEventListener("visibilitychange", onVisible);
  wait(firstMs ?? everyMs());
  return stop;
}
