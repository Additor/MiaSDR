/**
 * Tells the newest of several overlapping calls apart. `begin()` starts a call and returns `isLatest`, which turns false once
 * another call began or `cancel()` ran, so a slow answer cannot replace a newer one. `run()` does that for a read that returns
 * how to show its answer.
 */
export function latestCall() {
  let latest = 0;
  const begin = (): (() => boolean) => {
    const call = ++latest;
    return () => call === latest;
  };
  return {
    begin,
    cancel(): void {
      latest += 1;
    },
    async run(read: () => Promise<(() => void) | null>): Promise<void> {
      const isLatest = begin();
      const show = await read();
      if (isLatest()) show?.();
    },
  };
}
