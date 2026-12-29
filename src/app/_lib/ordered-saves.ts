/**
 * Saves of one value that a person changes again before the last save came back, such as a view or the order of tabs. They
 * reach the server one after another, so the last click is the one that stays. A read that was on its way during a save may
 * hold the older value: `readMark()` before it, and show what it says only when the mark still holds.
 */
export function orderedSaves() {
  let queue: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  let changes = 0;
  let newest = 0;
  return {
    /** `isNewest` is false once a later save was asked for: that one decides what the screen shows. */
    async save<T>(send: () => Promise<T>): Promise<{ answer: T; isNewest: boolean }> {
      const mine = ++newest;
      waiting += 1;
      changes += 1;
      const turn = queue.then(send);
      queue = turn.catch(() => undefined);
      try {
        const answer = await turn;
        return { answer, isNewest: mine === newest };
      } finally {
        waiting -= 1;
        changes += 1;
      }
    },
    /** Whether no save ran since the call, so a value read in between is the current one. */
    readMark(): () => boolean {
      const seen = changes;
      return () => waiting === 0 && changes === seen;
    },
  };
}
