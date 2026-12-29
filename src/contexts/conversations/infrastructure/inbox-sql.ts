import { sql, type SQL } from "drizzle-orm";
import { AUTOMATED_SENDER_PATTERN, AUTOMATED_SUBJECT_PATTERN } from "../domain/inbox-filter";
import { sqlName } from "@/platform/db/sql-values";

const flag = (alias: string, key: "autoReply" | "possibleBounce") => sql`coalesce(${sqlName(alias)}.raw->>${key}::text, 'false') = 'true'`;

/** The header marks the message as an automatic reply. */
export const autoReplyFlag = (alias: string): SQL => flag(alias, "autoReply");

/** The sender or subject reads like machine mail (no-reply, DMARC, delivery failure). */
export const automatedByPattern = (alias: string): SQL =>
  sql`(coalesce(${sqlName(alias)}.from_address, '') ~* ${AUTOMATED_SENDER_PATTERN}::text or coalesce(${sqlName(alias)}.subject, '') ~* ${AUTOMATED_SUBJECT_PATTERN}::text)`;

/**
 * An inbound message that never counts as unread: an auto-reply by header, or machine mail by pattern. A possible bounce
 * stays countable so someone looks at a notice the system could not verify, though it is filed with the auto-reply flag.
 */
const excludedFromUnread = (alias: string): SQL =>
  sql`((${autoReplyFlag(alias)} or ${automatedByPattern(alias)}) and not ${flag(alias, "possibleBounce")})`;

/**
 * True for a message `alias` that counts as unread. The one reading: the Inbox badge, the Unread view, a list row's count
 * and the marks on one thread all use it, so an auto-reply cannot read as unread in one of them and not another.
 */
export const unreadMessageSql = (alias: string): SQL =>
  sql`(${sqlName(alias)}.direction = 'inbound' and ${sqlName(alias)}.opened_at is null and not ${excludedFromUnread(alias)})`;
