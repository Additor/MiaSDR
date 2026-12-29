import { timestamp } from "drizzle-orm/pg-core";

/* The columns every table has, without the tenant column. `columns.ts` adds that one, and it reads the tenancy schema. */

export const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();

export const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull();
