import { and, desc, eq, isNull, lte, sql } from "drizzle-orm";
import { db } from "@/platform/db/client";
import { linkedinAccounts, linkedinConnectLinks, members } from "@/platform/db/schema";
import type { ConnectLink, LinkedInConnectStore } from "../application/linkedin-connect-ports";
import { advisoryLockTx, lockKeys } from "@/platform/db/advisory-locks";

const t = linkedinConnectLinks;

const toLink = (r: typeof t.$inferSelect): ConnectLink => ({
  id: r.id,
  organizationId: r.organizationId,
  providerName: r.providerName,
  secretHash: r.secretHash,
  status: r.status as ConnectLink["status"],
  expiresAt: r.expiresAt,
  providerAccountId: r.providerAccountId,
  reconnectAccountId: r.reconnectAccountId,
  lastError: r.lastError,
  createdAt: r.createdAt,
  completedAt: r.completedAt,
});

export const drizzleLinkedInConnectStore: LinkedInConnectStore = {
  async create(link, { maxPending, now }) {
    return db.transaction(async (tx) => {
      // Two requests at once must not both find room, because a vendor may tell only one open link apart.
      await advisoryLockTx(tx, lockKeys.linkedinConnectLink(link.organizationId));
      const [{ n }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(t)
        .where(and(eq(t.organizationId, link.organizationId), eq(t.status, "pending"), sql`${t.expiresAt} > ${now.toISOString()}::timestamptz`));
      if (n >= maxPending) return false;
      await tx.insert(t).values({ id: link.id, organizationId: link.organizationId, providerName: link.providerName, secretHash: link.secretHash, expiresAt: link.expiresAt, createdBy: link.createdBy, ownerUserId: link.ownerUserId, reconnectAccountId: link.reconnectAccountId });
      return true;
    });
  },

  async find(id) {
    const [row] = await db.select().from(t).where(eq(t.id, id));
    return row ? toLink(row) : null;
  },

  async complete(id, { providerAccountId, now }) {
    // The account row, when the sync created it, ties the link to it. A missing row leaves the column empty.
    const [link] = await db.select({ organizationId: t.organizationId, ownerUserId: t.ownerUserId }).from(t).where(eq(t.id, id));
    if (!link) return false;
    const [account] = await db
      .select({ id: linkedinAccounts.id })
      .from(linkedinAccounts)
      .where(and(eq(linkedinAccounts.organizationId, link.organizationId), eq(linkedinAccounts.providerAccountId, providerAccountId)));
    const rows = await db
      .update(t)
      .set({ status: "completed", completedAt: now, providerAccountId, linkedinAccountId: account?.id ?? null, lastError: null })
      .where(and(eq(t.organizationId, link.organizationId), eq(t.id, id), eq(t.status, "pending")))
      .returning({ id: t.id });
    if (rows.length === 1 && account && link.ownerUserId) {
      await db
        .update(linkedinAccounts)
        .set({ ownerUserId: link.ownerUserId })
        .where(
          and(
            eq(linkedinAccounts.id, account.id),
            isNull(linkedinAccounts.ownerUserId),
            sql`exists (select 1 from ${members} where ${members.organizationId} = ${link.organizationId} and ${members.userId} = ${link.ownerUserId})`,
          ),
        );
    }
    return rows.length === 1;
  },

  async noteAccount(id, providerAccountId) {
    await db.update(t).set({ providerAccountId }).where(and(eq(t.id, id), eq(t.status, "pending")));
  },

  async fail(id, error) {
    const rows = await db.update(t).set({ status: "failed", lastError: error.slice(0, 500) }).where(and(eq(t.id, id), eq(t.status, "pending"))).returning({ id: t.id });
    return rows.length === 1;
  },

  async noteError(id, error) {
    await db.update(t).set({ lastError: error.slice(0, 500) }).where(and(eq(t.id, id), eq(t.status, "pending")));
  },

  async expireDue(organizationId, now) {
    const rows = await db
      .update(t)
      .set({ status: "expired" })
      .where(and(eq(t.organizationId, organizationId), eq(t.status, "pending"), lte(t.expiresAt, now)))
      .returning({ account: t.providerAccountId });
    return rows.map((row) => row.account);
  },

  async listRecent(organizationId, limit, now) {
    // Open links first: the page asks about and cancels only what it lists, however many links came after one.
    const rows = await db
      .select()
      .from(t)
      .where(eq(t.organizationId, organizationId))
      .orderBy(sql`(${t.status} = 'pending' and ${t.expiresAt} > ${now.toISOString()}::timestamptz) desc`, desc(t.createdAt))
      .limit(limit);
    return rows.map((r) => {
      const link = toLink(r);
      // A pending link past its expiry reads as expired even before the next sweep marks it.
      const status = link.status === "pending" && link.expiresAt.getTime() <= now.getTime() ? ("expired" as const) : link.status;
      return { id: link.id, status, expiresAt: link.expiresAt, createdAt: link.createdAt, completedAt: link.completedAt, lastError: link.lastError };
    });
  },
};
