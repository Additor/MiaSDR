/** The text form of a UUID, for a pattern that holds one, such as a path. Match it with the `i` flag. */
export const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID = new RegExp(`^${UUID_PATTERN}$`, "i");

/** A UUID in its canonical text form, any case. An id that fails this cannot match a row, so a caller answers 404. */
export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
