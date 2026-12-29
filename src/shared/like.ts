/** Escapes the wildcards of LIKE and ILIKE, so a search for "50%" matches that text and not everything. */
export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, "\\$&");

/** The LIKE or ILIKE pattern of every value that starts with `text`. */
export const likeStarts = (text: string): string => `${escapeLike(text)}%`;

/** The LIKE or ILIKE pattern of every value that contains `text`. */
export const likeContains = (text: string): string => `%${escapeLike(text)}%`;
