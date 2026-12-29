import { timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/contexts/tenancy/infrastructure/schema";

export const pk = () => uuid("id").defaultRandom().primaryKey();

export { createdAt, updatedAt } from "./row-columns";

/** Tenant column. Every aggregate root and every table a worker reads without its parent carries one. */
export const orgId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" });

export const tstz = (name: string) => timestamp(name, { withTimezone: true });
