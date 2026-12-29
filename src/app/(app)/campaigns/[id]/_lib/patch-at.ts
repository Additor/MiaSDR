/** The list with `patch` merged into the item at `index`. */
export const patchAt = <T extends object>(items: readonly T[], index: number, patch: Partial<T>): T[] => items.map((item, i) => (i === index ? { ...item, ...patch } : item));
