/** A stored URL that may stand in an `href`: http or https. Anything else, such as `javascript:`, is null. */
export const webUrl = (url: string | null): string | null => (url && /^https?:\/\//i.test(url) ? url : null);
