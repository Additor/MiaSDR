import { and, eq, isNull } from "drizzle-orm";
import type { DbTx } from "@/platform/db/client";
import { endOAuthGrantTx } from "@/contexts/identity/infrastructure/mcp-oauth-grants";
import { mcpTokens } from "@/platform/db/schema";
import { advisoryLockTx, lockKeys } from "@/platform/db/advisory-locks";

/**
 * The organization's agent-send lock (docs/database.md, "Lock modes"). A member change (a role change or a removal,
 * `tenancy/infrastructure/drizzle-member-store.ts`) and a token revoke (`drizzle-mcp-token-admin-store.ts`) take it
 * exclusive before any row lock, so an agent action that starts after they answer sees the new state. A policy change
 * must take it the same way.
 */
export const lockAgentSend = (tx: DbTx, organizationId: string) =>
  advisoryLockTx(tx, lockKeys.agentSend(organizationId));

/**
 * Revokes the organization's live MCP tokens that match and answers how many. The caller holds `lockAgentSend`.
 * Tokens are revoked, never deleted: a later invitation makes a new member row, and the old tokens stay dead. An OAuth
 * grant also loses its consent and refresh tokens.
 */
export async function revokeMcpTokensTx(tx: DbTx, organizationId: string, match: { tokenId: string } | { userId: string } | "all"): Promise<number> {
  const scope = match === "all" ? undefined : "tokenId" in match ? eq(mcpTokens.id, match.tokenId) : eq(mcpTokens.userId, match.userId);
  const rows = await tx
    .update(mcpTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(mcpTokens.organizationId, organizationId), isNull(mcpTokens.revokedAt), scope))
    .returning({ id: mcpTokens.id, grantId: mcpTokens.oauthGrantId, userId: mcpTokens.userId });
  for (const { grantId, userId } of rows) {
    if (grantId) await endOAuthGrantTx(tx, { clientId: grantId.slice(`${organizationId}:${userId}:`.length), userId, organizationId });
  }
  return rows.length;
}
