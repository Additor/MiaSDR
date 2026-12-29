import { and, desc, eq, inArray, like, sql } from "drizzle-orm";
import { db, type DbHandle } from "@/platform/db/client";
import type { SuppressionAudit } from "../application/suppression-list";
import { recordAudit } from "@/contexts/tenancy/infrastructure/audit";
import { suppressionList } from "@/platform/db/schema";
import { removeSettingsSuppression } from "@/contexts/people/infrastructure/reachability";
import type { SuppressionListStore, SuppressionReason, SuppressionRow } from "../application/suppression-list";
import { suppressionReasonsBlocking } from "@/contexts/people/domain/reachability";
import { likeContains } from "@/shared/like";

const columns = { id: suppressionList.id, email: suppressionList.email, reason: suppressionList.reason, note: suppressionList.note, addedInSettings: suppressionList.addedInSettings, createdAt: suppressionList.createdAt };
const toRow = (row: { id: string; email: string; reason: string; note: string | null; addedInSettings: boolean; createdAt: Date }): SuppressionRow => ({ ...row, reason: row.reason as SuppressionReason });


export const drizzleSuppressionListStore: SuppressionListStore = {
  async list(organizationId, { q, limit, offset }) {
    const where = and(eq(suppressionList.organizationId, organizationId), q ? like(suppressionList.email, likeContains(q)) : undefined);
    const [rows, [{ total }]] = await Promise.all([
      db.select(columns).from(suppressionList).where(where).orderBy(desc(suppressionList.createdAt), suppressionList.email).limit(limit).offset(offset),
      db.select({ total: sql<number>`count(*)::int` }).from(suppressionList).where(where),
    ]);
    return { rows: rows.map(toRow), total };
  },

  async blockedEverywhere(organizationId, emails) {
    if (emails.length === 0) return new Set();
    const rows = await db
      .select({ email: suppressionList.email })
      .from(suppressionList)
      .where(and(eq(suppressionList.organizationId, organizationId), inArray(suppressionList.email, [...emails]), inArray(suppressionList.reason, suppressionReasonsBlocking("linkedin"))));
    return new Set(rows.map((r) => r.email));
  },

  async find(organizationId, id) {
    const [row] = await db.select(columns).from(suppressionList).where(and(eq(suppressionList.organizationId, organizationId), eq(suppressionList.id, id)));
    return row ? toRow(row) : null;
  },

  async remove(organizationId, id, audit) {
    await db.transaction(async (tx) => {
      await removeSettingsSuppression(tx, organizationId, id);
      await writeAudit(tx, audit);
    });
  },

  audit: (entry) => writeAudit(db, entry),
};

function writeAudit(handle: DbHandle, entry: SuppressionAudit) {
  return recordAudit(handle, { organizationId: entry.organizationId, actorUserId: entry.actorUserId, action: entry.action, entityType: "suppression", entityId: entry.entityId ?? undefined, meta: entry.meta });
}
