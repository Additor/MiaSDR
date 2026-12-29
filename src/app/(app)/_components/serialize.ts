/** The imported columns of a person or a company as rows to show: each value as text, anything nested as JSON. */
export const rawEntries = (raw: Record<string, unknown> | null): Array<{ key: string; value: string }> =>
  Object.entries(raw ?? {}).map(([key, value]) => ({ key, value: typeof value === "string" ? value : JSON.stringify(value) }));
