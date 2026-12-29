import { sql, type SQL } from "drizzle-orm";
import { sqlName } from "./sql-values";

/**
 * True for a message `alias` that a person wrote to us: inbound, and not flagged as an auto-reply or an unverified bounce
 * when it was filed. An out-of-office is history, so it makes nobody Replied. Every "did they reply?" reads this.
 */
export const genuineInboundSql = (alias: string): SQL => sql`(${sqlName(alias)}.direction = 'inbound' and coalesce(${sqlName(alias)}.raw->>'autoReply', 'false') <> 'true')`;
