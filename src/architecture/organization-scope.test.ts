import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { productFiles, tableCatalog } from "./db-statements";
import { unscopedStatements } from "./organization-scope";

/**
 * Every business row belongs to one organization, and every query filters by it (docs/decisions.md, Principles). This
 * test reads each select, update and delete on a table with an `organization_id` and asks for that filter.
 *
 * Statements that go without it stand here by reason, as `file#function kind table`, with a count when a function holds
 * more than one. Shrink only: when the function has the organization id at hand, add the filter instead of an entry.
 */
const UNSCOPED: Record<string, string[]> = {
  "A worker reads or sweeps due work of every organization. No id comes from a caller.": [
    "contexts/tenancy/infrastructure/drizzle-organization-store.ts#organizationTimeZones select channelSettings",
    "contexts/conversations/after-reply/infrastructure/drizzle-follow-up-engine.ts#claimDue update followUpStepRuns",
    "contexts/conversations/after-reply/infrastructure/drizzle-follow-up-engine.ts#settleDrafts select followUpStepRuns",
    "contexts/conversations/ai/infrastructure/drizzle-ai-job-worker-store.ts#claim update aiJobs",
    "contexts/conversations/infrastructure/drizzle-linkedin-reply-store.ts#listSubmitted select sendAttempts",
    "contexts/conversations/infrastructure/reply-attempt-ledger.ts#listUnsettledAttempts select sendAttempts",
    "contexts/mia/infrastructure/drizzle-mia-store.ts#hasDue select miaRuns",
    "contexts/outreach/email/infrastructure/drizzle-inbound-store.ts#listDueMailboxIds select mailboxes",
    "contexts/outreach/email/infrastructure/drizzle-outreach-store.ts#failedMailboxes select mailboxes",
    "contexts/outreach/email/infrastructure/drizzle-outreach-store.ts#listSendableMailboxIds select mailboxes",
    "contexts/outreach/email/infrastructure/drizzle-outreach-store.ts#listUncertain select sends",
    "contexts/outreach/email/infrastructure/drizzle-test-send-store.ts#listUncertain select sends",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-account-store.ts#listCredentialedOrganizations select integrationAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-inbound-read-store.ts#listDue select linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-open-operations-store.ts#listOpen select linkedinOpenOperations",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#expireUnacceptedInvitations select linkedinEnrollmentDetails",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#listActionableAccounts select linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#listUncertain select sends",
    "platform/jobs/failure-log.ts#clearTickFailures delete jobRuns",
    "platform/jobs/failure-log.ts#recentTickFailures select jobRuns",
    "contexts/conversations/ai/infrastructure/drizzle-ai-job-store.ts#organizationsWithSweepable select aiJobs",
    "contexts/conversations/after-reply/infrastructure/drizzle-follow-up-engine.ts#factsQuery select followUpRuns",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#claimPage select linkedinSearchQueries",
  ],
  "A worker settles the row its own claim or due read handed it. No request reaches these.": [
    "contexts/conversations/infrastructure/reply-attempt-ledger.ts#failAttempt update drafts",
    "contexts/conversations/infrastructure/reply-attempt-ledger.ts#failAttempt update sendAttempts",
    "contexts/conversations/infrastructure/reply-attempt-ledger.ts#markAttemptUncertain update drafts",
    "contexts/conversations/infrastructure/reply-attempt-ledger.ts#markAttemptUncertain update sendAttempts",
    "contexts/conversations/infrastructure/reply-attempt-ledger.ts#noteAttemptChecked update sendAttempts",
    "contexts/conversations/infrastructure/reply-attempt-ledger.ts#settleAttemptSentTx select sendAttempts",
    "contexts/outreach/email/infrastructure/drizzle-inbound-store.ts#clearMessageFailure update inboundEvents",
    "contexts/outreach/email/infrastructure/drizzle-inbound-store.ts#completeSync update mailboxes",
    "contexts/outreach/email/infrastructure/drizzle-inbound-store.ts#getMailbox select mailboxes",
    "contexts/outreach/email/infrastructure/drizzle-inbound-store.ts#loadFailures select inboundEvents",
    "contexts/outreach/email/infrastructure/drizzle-inbound-store.ts#recordFailure update mailboxes",
    "contexts/outreach/email/infrastructure/drizzle-inbound-store.ts#recordMessageGone update inboundEvents",
    "contexts/outreach/email/infrastructure/drizzle-outreach-store.ts#claimNext select mailboxes",
    "contexts/outreach/email/infrastructure/drizzle-outreach-store.ts#markSent update mailboxes",
    "contexts/outreach/email/infrastructure/drizzle-outreach-store.ts#releaseForProvider update mailboxes",
    "contexts/outreach/email/infrastructure/drizzle-test-send-store.ts#abandon update sends",
    "contexts/outreach/email/infrastructure/drizzle-test-send-store.ts#markFailed update sends",
    "contexts/outreach/email/infrastructure/drizzle-test-send-store.ts#markSent update sends",
    "contexts/outreach/email/infrastructure/drizzle-test-send-store.ts#markUnknown update sends",
    "contexts/outreach/email/infrastructure/drizzle-test-send-store.ts#recordRendered update sends",
    "contexts/outreach/email/infrastructure/drizzle-test-send-store.ts#settle update sends x2",
    "contexts/outreach/email/infrastructure/mailbox-state.ts#markMailboxUnavailableTx update mailboxes",
    "contexts/outreach/infrastructure/send-claim-sql.ts#deferUncertainCheck update sends",
    "contexts/outreach/infrastructure/send-claim-sql.ts#scheduleRetry update campaignEnrollments",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-inbound-read-store.ts#claim update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-inbound-read-store.ts#release update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-inbound-read-store.ts#saveCursor update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-open-operations-store.ts#accountHasOpenOperation select linkedinOpenOperations",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-open-operations-store.ts#close delete linkedinOpenOperations",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-open-operations-store.ts#lookupSubject select campaignEnrollments",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-open-operations-store.ts#noteChecked update linkedinOpenOperations",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-open-operations-store.ts#replyCheckSubject select sends",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-open-operations-store.ts#searchSubject select linkedinSearchQueries",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-open-operations-store.ts#sendSubject select sends",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#claimPage update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#disconnectAccount update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#fail update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#pauseAccountForLimit update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#release update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#returnAllowance update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#buildSendClaim select campaignEnrollments",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#buildSendClaim select sends",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#claimNext select linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#deferReplyCheck update campaignEnrollments",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#failForSlugCollision update linkedinEnrollmentDetails",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#holdRecipient update campaignEnrollments",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#markAlreadyConnected update campaignEnrollments",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#markReplyChecked update linkedinEnrollmentDetails",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#markResolveFailed update linkedinEnrollmentDetails",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#moveResolveToApi update linkedinEnrollmentDetails",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#pauseInvitationsForLimit update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#pauseInvitationsForLookupLimit update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#replyCheckClaim select linkedinEnrollmentDetails",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#replyCheckClaim select sends",
    "contexts/outreach/linkedin/infrastructure/linkedin-account-state.ts#countMessagesToday select sendAttempts",
    "contexts/outreach/linkedin/infrastructure/linkedin-account-state.ts#countMessagesToday select sends",
    "contexts/outreach/linkedin/infrastructure/linkedin-account-state.ts#disconnectLinkedInAccount update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/linkedin-account-state.ts#pauseLinkedInAccount update linkedinAccounts",
    "contexts/outreach/linkedin/infrastructure/linkedin-enrollment-progress.ts#advanceAfterInvitation update campaignEnrollments",
    "contexts/outreach/linkedin/infrastructure/linkedin-enrollment-progress.ts#advanceAfterInvitation update linkedinEnrollmentDetails",
    "contexts/outreach/linkedin/infrastructure/linkedin-enrollment-progress.ts#advanceAfterMessage update campaignEnrollments",
    "contexts/outreach/linkedin/infrastructure/linkedin-enrollment-progress.ts#applyAcceptance update campaignEnrollments",
    "contexts/outreach/linkedin/infrastructure/linkedin-enrollment-progress.ts#applyAcceptance update linkedinEnrollmentDetails",
    "contexts/conversations/infrastructure/drizzle-linkedin-reply-store.ts#usage select sendAttempts",
    "contexts/outreach/email/infrastructure/drizzle-outreach-store.ts#advanceEnrollment update campaignEnrollments",
    "contexts/outreach/email/infrastructure/drizzle-outreach-store.ts#recordMailboxCheck update mailboxes",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-open-operations-store.ts#replyCheckSubject select campaignEnrollments",
  ],
  "A subquery tied to a row of the statement around it, which carries the filter.": [
    "contexts/conversations/actions/infrastructure/work-queue-read.ts#queueConditions select conversations",
    "contexts/conversations/after-reply/infrastructure/after-reply-sql.ts#pickRulesSql select replyTypePicks",
    "contexts/conversations/after-reply/infrastructure/drizzle-follow-up-engine.ts#unlinked select followUpStepRuns",
    "contexts/conversations/infrastructure/drizzle-inbox-store.ts#conversationFilters select messages",
    "contexts/conversations/stopping/infrastructure/stop-requested-sql.ts#replyAskedToStopSql select messages",
    "contexts/conversations/stopping/infrastructure/stop-requested-sql.ts#stopRequestedSql select replyTypePicks",
    "contexts/outreach/infrastructure/drizzle-cross-campaign-notices.ts#sentStep select sends",
    "contexts/outreach/infrastructure/drizzle-enrollment-admin.ts#replaceSenders select sends",
    "contexts/outreach/infrastructure/enrollment-eligibility.ts#enrolled select campaignEnrollments",
    "contexts/outreach/infrastructure/send-claim-sql.ts#stepTaken select sends",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-inbound-store.ts#waitingForAcceptance select sends",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#searchReadOpen select linkedinOpenOperations",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#selectRecords select linkedinSearchQueries",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#claimNext select sends",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#notAwaitingVendor select linkedinOpenOperations",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-store.ts#senderListed select campaignSenders",
    "platform/jobs/prune.ts#pruneHistory select miaMessages",
    "read-models/agent-sends.ts#agentSendsOverview select campaignEnrollments",
  ],
  "A SELECT or a FROM written once. Each statement of the file that adds the WHERE filters by the organization there.": [
    "contexts/deals/infrastructure/crm-read.ts#contactFrom select people",
    "contexts/deals/infrastructure/crm-read.ts#board select deals",
    "contexts/deals/infrastructure/crm-read.ts#contactIds select people",
    "contexts/deals/infrastructure/crm-read.ts#contacts select people",
    "contexts/deals/infrastructure/crm-read.ts#personDealSelect select deals",
  ],
  "The id comes from a row the caller just read with the filter, in the same request or transaction.": [
    "contexts/agent-access/infrastructure/drizzle-mcp-token-store.ts#touch update mcpTokens",
    "contexts/conversations/after-reply/infrastructure/drizzle-follow-up-store.ts#draftVersion select followUpVersions",
    "contexts/conversations/after-reply/infrastructure/drizzle-follow-up-store.ts#latestPublished select followUpVersions",
    "contexts/conversations/after-reply/infrastructure/drizzle-follow-up-store.ts#stepsOf select followUpSteps",
    "contexts/conversations/infrastructure/agent-reply-gate.ts#attemptVia select mcpTokens",
    "contexts/mia/infrastructure/drizzle-mia-chat-store.ts#historyBefore select miaMessages",
    "contexts/outreach/infrastructure/drizzle-agent-campaign-store.ts#pending select campaignEnrollments",
    "contexts/outreach/infrastructure/drizzle-management-stores.ts#pick select people",
    "contexts/outreach/infrastructure/enrollment-end.ts#endEnrollmentsTx update campaignEnrollments",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-campaign-store.ts#pick select people",
    "contexts/people/infrastructure/linkedin-profile.ts#fillFromLinkedInProfileTx update people x2",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-batch-store.ts#countRunning select linkedinOpenOperations",
  ],
  "Runs before an organization is known, or looks for a clash across organizations on purpose.": [
    "contexts/tenancy/infrastructure/drizzle-invitation-reader.ts#find select invitations",
    "contexts/agent-access/infrastructure/drizzle-mcp-token-store.ts#findToken select mcpTokens",
    "app/api/webhooks/dev-fakes/route.ts#POST select linkedinAccounts",
    "contexts/identity/infrastructure/signup-facts.ts#canCreateAccount select invitations",
    "contexts/identity/infrastructure/signup-facts.ts#initialOrganizationId select members",
    "contexts/identity/infrastructure/signup-facts.ts#pendingInvitationEmail select invitations",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-account-store.ts#upsertAccounts select linkedinAccounts x2",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-connect-store.ts#complete select linkedinConnectLinks",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-connect-store.ts#fail update linkedinConnectLinks",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-connect-store.ts#find select linkedinConnectLinks",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-connect-store.ts#noteAccount update linkedinConnectLinks",
    "contexts/outreach/linkedin/infrastructure/drizzle-linkedin-connect-store.ts#noteError update linkedinConnectLinks",
  ],
};

const SRC = path.resolve(__dirname, "..");
const catalog = tableCatalog();

describe("organization filter", () => {
  it("stands in every query on a table with an organization, but the listed ones", () => {
    const counts = new Map<string, number>();
    for (const file of productFiles()) {
      for (const s of unscopedStatements(file, readFileSync(path.join(SRC, file), "utf8"), catalog.names, catalog.scoped)) {
        const key = `${file}#${s.owner} ${s.kind} ${s.target.binding}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const found = [...counts].map(([key, n]) => (n > 1 ? `${key} x${n}` : key)).sort();
    expect(found, "Add `eq(table.organizationId, organizationId)` to the statement. A worker that sweeps every organization on purpose gets an entry in UNSCOPED under its reason. A statement that no longer needs its entry in UNSCOPED: remove the entry.").toEqual(Object.values(UNSCOPED).flat().sort());
  });

  it("knows every table that carries an organization", () => {
    expect(catalog.scoped.size).toBeGreaterThan(60);
    expect([...catalog.scoped]).toEqual(expect.arrayContaining(["people", "campaigns", "drafts", "deals", "gridRows"]));
    expect(catalog.scoped.has("users")).toBe(false);
  });

  const found = (text: string) => unscopedStatements("sample.ts", text, catalog.names, catalog.scoped).map((s) => `${s.kind} ${s.target.binding}`);

  it("finds a query by id alone, through an alias, a namespace, a join and raw SQL", () => {
    expect(found("db.select().from(deals).where(eq(deals.id, id));")).toEqual(["select deals"]);
    expect(found("db.select().from(deals);")).toEqual(["select deals"]);
    expect(found("const d = deals;\ndb.delete(d).where(eq(d.id, id));")).toEqual(["delete deals"]);
    expect(found("db.update(schema.deals).set({ name }).where(eq(schema.deals.id, id));")).toEqual(["update deals"]);
    expect(found("db.select().from(deals).innerJoin(people, eq(people.id, deals.personId)).where(eq(deals.id, id));")).toEqual(["select deals"]);
    expect(found("db.execute(sql`select * from deals d where d.id = ${id}`);")).toEqual(["select deals"]);
    expect(found("db.execute(sql`update ${deals} set name = ${name} where id = ${id}`);")).toEqual(["update deals"]);
  });

  it("finds a scoped table joined to one without an organization", () => {
    expect(found("db.select().from(users).innerJoin(deals, eq(deals.ownerUserId, users.id)).where(eq(users.id, id));")).toEqual(["select deals"]);
    expect(found("db.execute(sql`select * from users u join members m on m.user_id = u.id where u.id = ${id}`);")).toEqual(["select members"]);
    expect(found("db.select().from(users).innerJoin(deals, eq(deals.ownerUserId, users.id)).where(eq(deals.organizationId, organizationId));")).toEqual([]);
  });

  it("does not take the filter of a left join or of a subquery in the select list for the statement's own", () => {
    expect(found("db.select().from(deals).leftJoin(people, and(eq(people.id, deals.personId), eq(people.organizationId, organizationId))).where(eq(deals.id, id));")).toEqual(["select deals"]);
    expect(found("db.execute(sql`select * from deals d left join people p on p.id = d.person_id and p.organization_id = ${org} where d.id = ${id}`);")).toEqual(["select deals"]);
    expect(found("db.execute(sql`select (select count(*) from tasks t where t.organization_id = ${org}) from deals d where d.id = ${id}`);")).toEqual(["select deals"]);
    expect(found("db.execute(sql`select * from deals d left join people p on p.id = d.person_id where d.organization_id = ${org}`);")).toEqual([]);
  });

  it("follows the property a filter reads, not the object it sits in", () => {
    expect(found("const input = { organizationId: actor.organizationId, id };\ndb.delete(deals).where(eq(deals.id, input.id));")).toEqual(["delete deals"]);
    expect(found("const input = { organizationId: actor.organizationId, id };\ndb.delete(deals).where(eq(deals.organizationId, input.organizationId));")).toEqual([]);
  });

  it("does not take a selected, written or commented organization for a filter", () => {
    expect(found("db.select({ organizationId: deals.organizationId }).from(deals).where(eq(deals.id, id));")).toEqual(["select deals"]);
    expect(found("db.execute(sql`select organization_id from deals where id = ${id}`);")).toEqual(["select deals"]);
    expect(found("db.execute(sql`select 1 from deals where id = ${id} -- organization_id\n`);")).toEqual(["select deals"]);
  });

  it("does not take two organization columns joined to each other for a filter", () => {
    expect(found("db.select().from(deals).innerJoin(people, and(eq(people.id, deals.personId), eq(people.organizationId, deals.organizationId))).where(eq(deals.id, id));")).toEqual(["select deals"]);
    expect(found("const p = alias(people, 'p');\ndb.select().from(deals).innerJoin(p, eq(p.organizationId, schema.deals.organizationId)).where(eq(deals.id, id));")).toEqual(["select deals"]);
    expect(found("db.execute(sql`select * from deals d join people p on p.organization_id = d.organization_id where d.id = ${id}`);")).toEqual(["select deals"]);
    expect(found("db.execute(sql`select 1 from ${deals} join ${people} on ${people.organizationId} = ${deals.organizationId}`);")).toEqual(["select deals"]);
    expect(found("db.select().from(deals).innerJoin(people, eq(people.organizationId, deals.organizationId)).where(eq(deals.organizationId, actor.organizationId));")).toEqual([]);
    // A subquery tied to the row of the statement around it, which the scan checks on its own.
    expect(found("const newest = sql`(select max(x.id) from tasks x where x.organization_id = d.organization_id)`;")).toEqual([]);
    expect(found("db.execute(sql`select * from deals d join people p on p.organization_id = d.organization_id where d.organization_id = ${actor.organizationId}`);")).toEqual([]);
  });

  it("accepts the filter itself, a helper or a constant that holds it, a row read with it, and a worker's own claim", () => {
    expect(found("db.select().from(deals).where(and(eq(deals.organizationId, organizationId), eq(deals.id, id)));")).toEqual([]);
    expect(found("const mine = (org: string, id: string) => and(eq(deals.organizationId, org), eq(deals.id, id));\ndb.delete(deals).where(mine(org, id));")).toEqual([]);
    expect(found("const [deal] = await db.select().from(deals).where(eq(deals.organizationId, organizationId));\nawait db.select().from(tasks).where(eq(tasks.dealId, deal.id));")).toEqual([]);
    expect(found("db.execute(sql`select * from deals where id = ${id} and organization_id = ${organizationId}`);")).toEqual([]);
    expect(found('db.update(aiJobs).set({ status: "done" }).where(heldBy("ai_jobs", job));')).toEqual([]);
    expect(found("db.select().from(users).where(eq(users.id, id));")).toEqual([]);
  });
});
