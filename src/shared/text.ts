/** Text as HTML text or an attribute value in double quotes. */
export const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** "this lead" as the start of a sentence: "This lead". */
export const upperFirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** One line: every run of spaces and line breaks is one space. */
export const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** At most `max` characters for a prompt. The mark tells the model that text is missing. */
export const truncated = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n[truncated]` : text);

/** `decodeURIComponent` that leaves text with a stray `%` as it is. */
export function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** A value of an outside answer as text without spaces around it. Null for anything else, and for empty text. */
export const textOrNull = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
