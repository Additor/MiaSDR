/** Counts by name into the `detail` a job reports: `const count = tallyInto(detail); count("failed")`. */
export const tallyInto = (detail: Record<string, number>) => (key: string): number => (detail[key] = (detail[key] ?? 0) + 1);
