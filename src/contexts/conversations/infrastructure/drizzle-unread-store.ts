import { sql } from "drizzle-orm";
import { unreadMessageSql } from "./inbox-sql";
import { db } from "@/platform/db/client";
import type { UnreadStore } from "../application/unread-count";
import { rowsOf } from "@/platform/db/sql-values";

export const drizzleUnreadStore: UnreadStore = {
  async counts(organizationId) {
    const rows = rowsOf<{ channel: string; n: number }>(await db.execute(sql`
      select m.channel, count(*)::int as n
      from messages m
      where m.organization_id = ${organizationId}
        and ${unreadMessageSql("m")}
      group by m.channel
    `));
    const by = (channel: string) => rows.find((r) => r.channel === channel)?.n ?? 0;
    return { total: rows.reduce((sum, r) => sum + r.n, 0), linkedin: by("linkedin"), email: by("email") };
  },
};
