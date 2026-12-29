/**
 * The rules of `useServerDraft`, without React: what happens to a person's text when they type, when their save succeeds and
 * when the server's copy changes. Values are compared as JSON.
 */
export interface Draft<T> {
  value: T;
  /** The server's copy this draft last saw. */
  seen: string;
  /** The server's copy changed under this person's edits. */
  baseChanged: boolean;
  /** The text a save sent, until a server copy arrives. */
  adopting: string | null;
}

const keyOf = (value: unknown) => JSON.stringify(value);
/** The server trims what a form sends. Two copies that differ in outer spaces alone are the same save. */
const trimmedKey = (json: string) => JSON.stringify(JSON.parse(json, (_key, value: unknown) => (typeof value === "string" ? value.trim() : value)));

export const newDraft = <T>(saved: T): Draft<T> => ({ value: saved, seen: keyOf(saved), baseChanged: false, adopting: null });

/** The server's copy as it is now, folded into the draft. Returns the same draft when nothing changed. */
export function followServer<T>(draft: Draft<T>, saved: T): Draft<T> {
  const savedKey = keyOf(saved);
  if (savedKey === draft.seen) return draft;
  const typed = keyOf(draft.value);
  // During a save, only the text it sent counts as unedited: typing the old value back right after a save is an edit.
  if (typed === (draft.adopting ?? draft.seen)) return newDraft(saved);
  // Text typed after a save is a new edit. The copy that save stored is this person's own; any other copy is someone else's.
  const ownSave = draft.adopting !== null && trimmedKey(savedKey) === trimmedKey(draft.adopting);
  return { value: draft.value, seen: savedKey, baseChanged: !ownSave && typed !== savedKey, adopting: null };
}

/** A save of `sent` succeeded, and its copy arrives with the next refresh. The text on screen stays: it may be newer. */
export const saveSent = <T>(draft: Draft<T>, sent: T): Draft<T> => ({ ...draft, adopting: keyOf(sent) });

/** True while the text on screen is what a save just stored, so it is no unsaved change though `saved` still holds the old one. */
export const isSettling = <T>(draft: Draft<T>): boolean => draft.adopting !== null && draft.adopting === keyOf(draft.value);
