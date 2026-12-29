"use client";

import { useState, type SetStateAction } from "react";
import { followServer, isSettling, newDraft, saveSent } from "./server-draft";

/**
 * A form's text on top of what the server last said. `useState(saved)` reads the server once, so a value that changed since,
 * by a save, a colleague or an agent, shows as this person's unsaved change and Save writes the old value back.
 *
 * With no edits the draft follows the server. With edits it keeps them and sets `baseChanged`, so the form can say so.
 * Call `adoptNext` when a save succeeds, from the handler that sent it, so it names the text of that render: the server may have trimmed the text, and its copy is the one to keep. Until the
 * refresh brings that copy, `saved` still holds the old value, so `settling` says the text on screen is already stored and a
 * form leaves it out of `dirty`. The rules are in `./server-draft.ts`.
 */
export function useServerDraft<T>(saved: T) {
  const [held, setHeld] = useState(() => newDraft(saved));
  const draft = followServer(held, saved);
  if (draft !== held) setHeld(draft);
  return {
    value: draft.value,
    setValue: (next: SetStateAction<T>) => setHeld((d) => ({ ...d, value: typeof next === "function" ? (next as (value: T) => T)(d.value) : next })),
    baseChanged: draft.baseChanged,
    /** Back to the server's copy. */
    discard: () => setHeld((d) => ({ ...d, value: saved, baseChanged: false })),
    adoptNext: () => setHeld((d) => saveSent(d, draft.value)),
    settling: isSettling(draft),
  };
}
