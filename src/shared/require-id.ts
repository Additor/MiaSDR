import { NotFoundError } from "./errors";
import { isUuid } from "./uuid";

/** An id that is not a UUID names nothing, so it answers 404 like an unknown one. `what` is the thing as the message names it. */
export function requireId(id: string, what: string): void {
  if (!isUuid(id)) throw new NotFoundError(`${what} not found`);
}
