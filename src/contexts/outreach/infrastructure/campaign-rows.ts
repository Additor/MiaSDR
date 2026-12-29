import { and, eq, sql } from "drizzle-orm";
import { db, type DbTx } from "@/platform/db/client";
import { campaignEnrollments, campaigns } from "@/platform/db/schema";
import { recordAudit } from "@/contexts/tenancy/infrastructure/audit";
import type { CampaignStatusChange } from "../domain/campaign";
import { checkedStatusChange, statusMarks } from "./drizzle-management-stores";

/* The writes on a `campaigns` row that mean the same on both channels. */

export async function furthestStepOf(organizationId: string, id: string, tx?: DbTx): Promise<number> {
  const [row] = await (tx ?? db)
    .select({ furthest: sql<number>`coalesce(max(${campaignEnrollments.currentStep}), 0)::int` })
    .from(campaignEnrollments)
    .where(and(eq(campaignEnrollments.organizationId, organizationId), eq(campaignEnrollments.campaignId, id)));
  return row.furthest;
}

export async function setCampaignStatus<Step>(organizationId: string, id: string, change: CampaignStatusChange<Step>, tx?: DbTx): Promise<boolean> {
  const rows = await (tx ?? db).update(campaigns).set({ status: change.to, ...statusMarks(change) }).where(checkedStatusChange(organizationId, id, change)).returning({ id: campaigns.id });
  return rows.length > 0;
}

export async function deleteDraftCampaign(organizationId: string, id: string, audit: Parameters<typeof recordAudit>[1]): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx.delete(campaigns).where(and(eq(campaigns.organizationId, organizationId), eq(campaigns.id, id), eq(campaigns.status, "draft"))).returning({ id: campaigns.id });
    if (rows.length > 0) await recordAudit(tx, audit);
    return rows.length > 0;
  });
}

/** Archives only a completed campaign, in one statement, so a status change cannot slip in between the check and the write. */
export async function setCampaignArchived(channel: "email" | "linkedin", organizationId: string, id: string, archived: boolean): Promise<boolean> {
  const rows = await db
    .update(campaigns)
    .set({ archivedAt: archived ? new Date() : null })
    .where(and(eq(campaigns.organizationId, organizationId), eq(campaigns.id, id), eq(campaigns.channel, channel), archived ? eq(campaigns.status, "completed") : undefined))
    .returning({ id: campaigns.id });
  return rows.length > 0;
}
