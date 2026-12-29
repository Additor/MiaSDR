import { isUuid } from "@/shared/uuid";

/** An owner the use case accepts: me, none or a user id. Anything else is dropped rather than failing the page. */
export const ownerParam = (owner: string | undefined): string | undefined => (owner === "me" || owner === "none" || isUuid(owner) ? owner : undefined);
