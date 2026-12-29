import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "@/contexts/identity/infrastructure/schema";
import { mcpTokens } from "@/contexts/agent-access/infrastructure/schema";
import { people } from "@/contexts/people/infrastructure/schema";
import { createdAt, orgId, pk, tstz, updatedAt } from "@/platform/db/columns";
import { ENROLLMENT_STATUSES, type EnrollmentStatus } from "../domain/enrollment-status";
import type { BouncePause } from "../domain/bounce-pause";
import type { CampaignStatus } from "../domain/campaign";
import { SEND_STATUSES, SEND_UNRESOLVED, type SendStatus } from "../domain/send-status";
import { SEARCH_STATUSES, type SearchStatus } from "../linkedin/domain/linkedin-search";
import { OPEN_OPERATION_KINDS, type OpenOperationKind } from "../linkedin/domain/linkedin-operations";
import { inList } from "@/platform/db/sql-values";
import type { MailboxStatus } from "../domain/mailbox-status";

/**
 * Outreach: email and LinkedIn share one campaign and enrollment model,
 * split by `channel`. Sends are rows in `sends`; limits are computed from
 * them, so there is no counter to read and write back.
 */

export interface WorkingHours {
  timeZone: string;
  /** Keyed 0 (Sunday) to 6; absent day = off. */
  days: Record<string, Array<{ start: string; end: string }>>;
}

export const mailboxes = pgTable(
  "mailboxes",
  {
    id: pk(),
    organizationId: orgId(),
    /** Globally unique: inbound Gmail pushes resolve the organization through it. */
    emailAddress: text("email_address").notNull().unique(),
    displayName: text("display_name"),
    status: text("status").$type<MailboxStatus>().notNull(),
    lastError: text("last_error"),
    lastTestedAt: tstz("last_tested_at"),
    /** When the mailbox stopped sending. A send that succeeds or a person's check clears it, not the hourly check. Drives follow-up takeover by another mailbox. */
    unavailableSince: tstz("unavailable_since"),
    /** Gmail History cursor. Never overwritten by a watch renewal. */
    gmailHistoryCursor: text("gmail_history_cursor"),
    lastSyncedAt: tstz("last_synced_at"),
    dailySendLimit: integer("daily_send_limit").notNull().default(30),
    signatureHtml: text("signature_html"),
    workingHours: jsonb("working_hours").$type<WorkingHours>(),
    /** Earliest time the next email may leave this mailbox (spacing between sends). */
    nextSendAt: tstz("next_send_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("mailboxes_id_org_uq").on(t.id, t.organizationId),
    check("mailboxes_status_ck", sql`${t.status} in ('connected', 'failed', 'disabled')`),
    check("mailboxes_limit_ck", sql`${t.dailySendLimit} between 1 and 200`),
    index("mailboxes_org_idx").on(t.organizationId),
  ],
);

export const linkedinAccounts = pgTable(
  "linkedin_accounts",
  {
    id: pk(),
    organizationId: orgId(),
    /** Which vendor runs this account. Set when the row is created and never changed. */
    provider: text("provider").notNull().default("unipile"),
    /** The vendor's account id used for API calls. */
    providerAccountId: text("provider_account_id").notNull().unique(),
    /** Ids this account had before a reconnect brought a new one. Deliveries from before then still name them. */
    formerProviderAccountIds: text("former_provider_account_ids").array().notNull().default(sql`'{}'::text[]`),
    /** The LinkedIn member id. Globally unique: webhooks resolve the organization through it. */
    linkedinId: text("linkedin_id").notNull().unique(),
    username: text("username"),
    name: text("name"),
    headline: text("headline"),
    profileData: jsonb("profile_data").$type<Record<string, unknown>>(),
    status: text("status").notNull().default("connected"),
    isPremium: boolean("is_premium").notNull().default(false),
    dailyInviteLimit: integer("daily_invite_limit").notNull().default(20),
    /** Cap on LinkedIn messages (first messages and replies) per UTC day. Counted from `sends` and `send_attempts`. */
    dailyMessageLimit: integer("daily_message_limit").notNull().default(50),
    /** Set when LinkedIn refuses invitations; cleared by the daily rollover. */
    limitReachedUntil: tstz("limit_reached_until"),
    searchLeadsToday: integer("search_leads_today").notNull().default(0),
    /** UTC day (yyyy-mm-dd) that `search_leads_today` counts. A claim on a later day starts the count again. */
    searchDay: text("search_day"),
    /** Holds the account for one search page (in use) and then for the pacing gap. Expires on its own after a crash. */
    searchLeaseUntil: tstz("search_lease_until"),
    workingHours: jsonb("working_hours").$type<WorkingHours>(),
    nextAllowedRunAt: tstz("next_allowed_run_at"),
    /** Where reading this account's inbox has got to, for a vendor that has no webhook for messages. Its shape belongs to the vendor's adapter. */
    inboundCursor: jsonb("inbound_cursor"),
    /** When a full read of the inbox last started. A claim refuses such an account when this is old: a stop request may be waiting unread. */
    inboundReadAt: tstz("inbound_read_at"),
    /** No read of this inbox starts before this: a worker holds it, or its last read failed and waits its turn. */
    inboundLeaseUntil: tstz("inbound_lease_until"),
    /** A limit stopped invitations and lookups alone, until this moment. Messages and replies go on. */
    invitesPausedUntil: tstz("invites_paused_until"),
    /**
     * For a vendor that captures only later events: when this account came back from a reconnect. Replies written before this
     * were never read, so a lead whose `reply_checked_at` is older gets a look at the thread before the next campaign message.
     */
    inboxGapUntil: tstz("inbox_gap_until"),
    /**
     * The member whose LinkedIn this is. Set when they connect it through a link; null for an account that arrived by
     * sync or before owners existed, until an admin picks one. An agent's search uses only accounts its token's person
     * owns and accounts with no owner.
     */
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("linkedin_accounts_id_org_uq").on(t.id, t.organizationId),
    check("linkedin_accounts_status_ck", sql`${t.status} in ('connected', 'disconnected')`),
    check("linkedin_accounts_provider_ck", sql`${t.provider} in ('unipile', 'edges', 'gtmapi', 'linkedapi')`),
    check("linkedin_accounts_invite_limit_ck", sql`${t.dailyInviteLimit} between 1 and 100`),
    check("linkedin_accounts_message_limit_ck", sql`${t.dailyMessageLimit} between 1 and 200`),
  ],
);

/**
 * A pending connection through a vendor's link. A notify callback carries the
 * link id and a secret; only the SHA-256 of the secret is stored. The row
 * ties the callback to the organization that asked for it.
 */
export const linkedinConnectLinks = pgTable(
  "linkedin_connect_links",
  {
    id: pk(),
    organizationId: orgId(),
    /** The `name` sent with the link; a callback echoes it back to find this row. */
    providerName: text("provider_name").notNull().unique(),
    /** hex SHA-256 of the notify secret. */
    secretHash: text("secret_hash").notNull(),
    url: text("url"),
    status: text("status").notNull().default("pending"),
    expiresAt: tstz("expires_at").notNull(),
    /** The vendor's account id, once the link's vendor or a callback names it. */
    providerAccountId: text("provider_account_id"),
    linkedinAccountId: uuid("linkedin_account_id"),
    /** The account a reconnect link is for. Null on a link for a new account. */
    reconnectAccountId: uuid("reconnect_account_id"),
    lastError: text("last_error"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    /** The member the person connecting named as the new account's owner, or null for none. */
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    completedAt: tstz("completed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.linkedinAccountId, t.organizationId], foreignColumns: [linkedinAccounts.id, linkedinAccounts.organizationId] }),
    check("linkedin_connect_links_status_ck", sql`${t.status} in ('pending', 'completed', 'expired', 'failed')`),
    check("linkedin_connect_links_hash_ck", sql`${t.secretHash} ~ '^[0-9a-f]{64}$'`),
    check("linkedin_connect_links_done_ck", sql`(${t.status} = 'completed') = (${t.completedAt} is not null)`),
    index("linkedin_connect_links_org_idx").on(t.organizationId, t.status, t.createdAt),
  ],
);

export interface CampaignStep {
  /** 1-based, contiguous. */
  stepNumber: number;
  /** email: initial or follow-up. linkedin: invitation, message (sent after acceptance). */
  kind: "email" | "invitation" | "message";
  subject?: string;
  body: string;
  /** Days to wait after the previous step. */
  waitDays: number;
}

export const campaigns = pgTable(
  "campaigns",
  {
    id: pk(),
    organizationId: orgId(),
    channel: text("channel").notNull(),
    name: text("name").notNull(),
    status: text("status").$type<CampaignStatus>().notNull().default("draft"),
    steps: jsonb("steps").$type<CampaignStep[]>().default([]).notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    /** Set when a completed campaign is archived. Null means visible in the default list. */
    archivedAt: tstz("archived_at"),
    /** The MCP token of the agent that last started or resumed the campaign; null when a person did. */
    startedViaTokenId: uuid("started_via_token_id"),
    /** A person or the bounce breaker paused the campaign, so only a person resumes it. An agent's pause leaves it false. */
    personPaused: boolean("person_paused").notNull().default(false),
    /** The bounce rate counts sends claimed from here on. A start or resume moves it. */
    sendsCountedFrom: tstz("sends_counted_from").defaultNow().notNull(),
    /** The count that made the bounce breaker pause the campaign. A start, a resume or a completion clears it. */
    bouncePause: jsonb("bounce_pause").$type<BouncePause>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("campaigns_id_org_uq").on(t.id, t.organizationId),
    // The migration writes `ON DELETE SET NULL (started_via_token_id)`.
    foreignKey({ name: "campaigns_started_via_token_fk", columns: [t.startedViaTokenId, t.organizationId], foreignColumns: [mcpTokens.id, mcpTokens.organizationId] }).onDelete("set null"),
    check("campaigns_channel_ck", sql`${t.channel} in ('email', 'linkedin')`),
    check("campaigns_status_ck", sql`${t.status} in ('draft', 'active', 'paused', 'completed')`),
    index("campaigns_org_status_idx").on(t.organizationId, t.status),
  ],
);

/** Optional sender pool for a campaign. Empty means every connected mailbox or LinkedIn account in the organization. */
export const campaignSenders = pgTable(
  "campaign_senders",
  {
    id: pk(),
    organizationId: orgId(),
    campaignId: uuid("campaign_id").notNull(),
    mailboxId: uuid("mailbox_id"),
    linkedinAccountId: uuid("linkedin_account_id"),
  },
  (t) => [
    foreignKey({ columns: [t.campaignId, t.organizationId], foreignColumns: [campaigns.id, campaigns.organizationId] }).onDelete("cascade"),
    foreignKey({ columns: [t.mailboxId, t.organizationId], foreignColumns: [mailboxes.id, mailboxes.organizationId] }).onDelete("cascade"),
    foreignKey({ columns: [t.linkedinAccountId, t.organizationId], foreignColumns: [linkedinAccounts.id, linkedinAccounts.organizationId] }).onDelete("cascade"),
    check("campaign_senders_one_ck", sql`(${t.mailboxId} is null) <> (${t.linkedinAccountId} is null)`),
    uniqueIndex("campaign_senders_mailbox_uq").on(t.campaignId, t.mailboxId).where(sql`${t.mailboxId} is not null`),
    uniqueIndex("campaign_senders_linkedin_uq").on(t.campaignId, t.linkedinAccountId).where(sql`${t.linkedinAccountId} is not null`),
  ],
);

/** A person in a campaign. */
export const campaignEnrollments = pgTable(
  "campaign_enrollments",
  {
    id: pk(),
    organizationId: orgId(),
    campaignId: uuid("campaign_id").notNull(),
    personId: uuid("person_id").notNull(),
    /** Copied from the campaign so channel-specific claims can use one index. */
    channel: text("channel").notNull(),
    status: text("status").$type<EnrollmentStatus>().notNull().default("pending"),
    /** Steps already completed; the next step to send is currentStep + 1. */
    currentStep: integer("current_step").notNull().default(0),
    mailboxId: uuid("mailbox_id"),
    linkedinAccountId: uuid("linkedin_account_id"),
    nextSendAt: tstz("next_send_at"),
    lastSentAt: tstz("last_sent_at"),
    /** Per-enrollment merge fields on top of the person's own data. */
    mergeFields: jsonb("merge_fields").$type<Record<string, string>>().default({}).notNull(),
    stopReason: text("stop_reason"),
    /** The MCP token of the agent that enrolled the person; null when a person did. The agent enroll limit counts these. */
    enrolledViaTokenId: uuid("enrolled_via_token_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({ columns: [t.campaignId, t.organizationId], foreignColumns: [campaigns.id, campaigns.organizationId] }).onDelete("cascade"),
    // The migration writes `ON DELETE SET NULL (enrolled_via_token_id)`.
    foreignKey({ name: "campaign_enrollments_enrolled_via_token_fk", columns: [t.enrolledViaTokenId, t.organizationId], foreignColumns: [mcpTokens.id, mcpTokens.organizationId] }).onDelete("set null"),
    index("campaign_enrollments_agent_idx").on(t.organizationId, t.createdAt).where(sql`${t.enrolledViaTokenId} is not null`),
    foreignKey({ columns: [t.personId, t.organizationId], foreignColumns: [people.id, people.organizationId] }).onDelete("restrict"),
    foreignKey({ columns: [t.mailboxId, t.organizationId], foreignColumns: [mailboxes.id, mailboxes.organizationId] }),
    foreignKey({ columns: [t.linkedinAccountId, t.organizationId], foreignColumns: [linkedinAccounts.id, linkedinAccounts.organizationId] }),
    unique("enrollments_campaign_person_uq").on(t.campaignId, t.personId),
    unique("enrollments_id_org_uq").on(t.id, t.organizationId),
    check("enrollments_channel_ck", sql`${t.channel} in ('email', 'linkedin')`),
    check("enrollments_status_ck", inList(t.status, ENROLLMENT_STATUSES)),
    check("enrollments_step_ck", sql`${t.currentStep} >= 0`),
    // The claim query scans active enrollments that are due.
    index("enrollments_due_idx").on(t.channel, t.nextSendAt).where(sql`${t.status} = 'active'`),
    index("enrollments_person_idx").on(t.personId),
  ],
);

/** LinkedIn-only progress for an enrollment. */
export const linkedinEnrollmentDetails = pgTable(
  "linkedin_enrollment_details",
  {
    enrollmentId: uuid("enrollment_id").primaryKey(),
    organizationId: orgId(),
    /** Unipile provider id once the profile is resolved. */
    providerId: text("provider_id"),
    profileUrl: text("profile_url"),
    connectionState: text("connection_state").notNull().default("none"),
    requestSentAt: tstz("request_sent_at"),
    acceptedAt: tstz("accepted_at"),
    resolveRetryCount: integer("resolve_retry_count").notNull().default(0),
    resolveNextAttemptAt: tstz("resolve_next_attempt_at"),
    resolveLastError: text("resolve_last_error"),
    /** The LinkedIn member URN, where a vendor names people by it. */
    memberUrn: text("member_urn"),
    /** The product the next lookup uses after a vendor's lookup finished without a person. Null: start with the classic lookup. */
    resolveNextApi: text("resolve_next_api"),
    /** The account whose lookup led to `resolve_next_api`, which runs it while it stays connected. */
    resolveNextAccount: uuid("resolve_next_account"),
    /** When this lead's thread was last read after the account's inbox gap. */
    replyCheckedAt: tstz("reply_checked_at"),
  },
  (t) => [
    foreignKey({ columns: [t.enrollmentId, t.organizationId], foreignColumns: [campaignEnrollments.id, campaignEnrollments.organizationId] }).onDelete("cascade"),
    check("linkedin_details_state_ck", sql`${t.connectionState} in ('none', 'request_sent', 'connected')`),
    index("linkedin_details_resolve_idx").on(t.resolveNextAttemptAt),
    index("linkedin_details_member_urn_idx").on(t.memberUrn),
  ],
);

/**
 * A LinkedIn action a vendor accepted and has not finished. Only open work lives here: the row goes when the action settles, and
 * the subject keeps its own status (a send stays `sending`). No foreign key to the subject, because a purge must leave the row
 * for the settle job, which cancels the action at the vendor and closes it.
 */
export const linkedinOpenOperations = pgTable(
  "linkedin_open_operations",
  {
    id: pk(),
    organizationId: orgId(),
    linkedinAccountId: uuid("linkedin_account_id").notNull(),
    /** The account id it was submitted as. A reconnect can bring a new id, and the action still answers to the old one. */
    providerAccountRef: text("provider_account_ref").notNull(),
    kind: text("kind").$type<OpenOperationKind>().notNull(),
    /** The send, enrollment or search it acts for. */
    subjectId: uuid("subject_id").notNull(),
    operation: text("operation").notNull(),
    /** The product a lookup ran on. Null: classic. */
    api: text("api"),
    /** How many people a search asked for, which its account's allowance holds until it finishes. */
    rowLimit: integer("row_limit"),
    submittedAt: tstz("submitted_at").notNull(),
    /** When the settle job last read it, so one slow vendor does not hold the rest back. */
    checkedAt: tstz("checked_at"),
  },
  (t) => [
    foreignKey({ columns: [t.linkedinAccountId, t.organizationId], foreignColumns: [linkedinAccounts.id, linkedinAccounts.organizationId] }).onDelete("cascade"),
    unique("linkedin_open_operations_subject_uq").on(t.kind, t.subjectId),
    check("linkedin_open_operations_kind_ck", inList(t.kind, OPEN_OPERATION_KINDS)),
    index("linkedin_open_operations_org_idx").on(t.organizationId),
    index("linkedin_open_operations_account_idx").on(t.linkedinAccountId),
    index("linkedin_open_operations_checked_idx").on(t.checkedAt),
  ],
);

/**
 * One row per step attempt. Inserting the row is the claim: the unique key
 * means a step is sent once even if two ticks race. A daily limit is the
 * count of today's rows for the sender.
 */
export const sends = pgTable(
  "sends",
  {
    id: pk(),
    organizationId: orgId(),
    /** campaign: a step of an enrollment. test: a mailbox test send, no enrollment. */
    kind: text("kind").notNull().default("campaign"),
    /** Null only for kind=test. */
    enrollmentId: uuid("enrollment_id"),
    /** Null only for kind=test. */
    stepNumber: integer("step_number"),
    channel: text("channel").notNull(),
    /** Recipient of a test send. Null for campaign sends (the person is on the enrollment). */
    toAddress: text("to_address"),
    /** Admin who triggered a test send. */
    requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),
    /** sending: claimed, provider call not confirmed. unknown: crashed or timed out mid-call, needs reconciliation. */
    status: text("status").$type<SendStatus>().notNull().default("sending"),
    mailboxId: uuid("mailbox_id"),
    /** Set when another mailbox took over this follow-up; the mailbox that sent the earlier steps. Null for ordinary sends. */
    takenOverFromMailboxId: uuid("taken_over_from_mailbox_id"),
    linkedinAccountId: uuid("linkedin_account_id"),
    subject: text("subject"),
    body: text("body"),
    /** Message-ID header we generate before sending, so an unknown send can be found in the mailbox. */
    rfcMessageId: text("rfc_message_id"),
    providerMessageId: text("provider_message_id"),
    providerThreadId: text("thread_id"),
    inReplyTo: text("in_reply_to"),
    references: text("references").array(),
    attempt: integer("attempt").notNull().default(1),
    error: text("error"),
    claimedAt: tstz("claimed_at").defaultNow().notNull(),
    sentAt: tstz("sent_at"),
    /** When a verified hard bounce landed for this send. */
    bouncedAt: tstz("bounced_at"),
    /** When a reconciler looks at an unconfirmed send again. A send nobody can settle moves back, so it never holds up the rest. */
    nextCheckAt: tstz("next_check_at"),
    createdAt: createdAt(),
  },
  (t) => [
    // No action: a delete of an enrollment removes its sends first, so the sends delete trigger sees each one.
    foreignKey({ columns: [t.enrollmentId, t.organizationId], foreignColumns: [campaignEnrollments.id, campaignEnrollments.organizationId] }),
    // History blocks removal of its mailbox or account (no action).
    foreignKey({ name: "sends_mailbox_fk", columns: [t.mailboxId, t.organizationId], foreignColumns: [mailboxes.id, mailboxes.organizationId] }),
    foreignKey({ name: "sends_taken_over_mailbox_fk", columns: [t.takenOverFromMailboxId, t.organizationId], foreignColumns: [mailboxes.id, mailboxes.organizationId] }),
    foreignKey({ name: "sends_linkedin_account_fk", columns: [t.linkedinAccountId, t.organizationId], foreignColumns: [linkedinAccounts.id, linkedinAccounts.organizationId] }),
    unique("sends_enrollment_step_uq").on(t.enrollmentId, t.stepNumber),
    check("sends_channel_ck", sql`${t.channel} in ('email', 'linkedin')`),
    check("sends_kind_ck", sql`${t.kind} in ('campaign', 'test')`),
    check(
      "sends_kind_shape_ck",
      sql`(${t.kind} = 'campaign' and ${t.enrollmentId} is not null and ${t.stepNumber} is not null)
        or (${t.kind} = 'test' and ${t.enrollmentId} is null and ${t.stepNumber} is null and ${t.channel} = 'email'
            and ${t.mailboxId} is not null and ${t.toAddress} is not null)`,
    ),
    // Test-send rate limit: count of a mailbox's recent test rows.
    index("sends_mailbox_test_idx").on(t.mailboxId, t.claimedAt).where(sql`${t.kind} = 'test'`),
    check("sends_status_ck", inList(t.status, SEND_STATUSES)),
    index("sends_mailbox_day_idx").on(t.mailboxId, t.claimedAt),
    index("sends_linkedin_day_idx").on(t.linkedinAccountId, t.claimedAt),
    // Organization-wide reads: the analytics read model, the unconfirmed sends count, the lead delete guard.
    index("sends_org_status_idx").on(t.organizationId, t.status),
    // What the reconcilers read: the unconfirmed sends due for a look, oldest first.
    index("sends_uncertain_due_idx").on(t.channel, sql`coalesce(${t.nextCheckAt}, ${t.claimedAt})`).where(inList(t.status, SEND_UNRESOLVED)),
    uniqueIndex("sends_rfc_message_uq").on(t.rfcMessageId).where(sql`${t.rfcMessageId} is not null`),
    uniqueIndex("sends_provider_message_uq")
      .on(t.channel, t.providerMessageId)
      .where(sql`${t.providerMessageId} is not null`),
  ],
);

/** A LinkedIn first-degree connection with an account, and the chat used for messages. */
export const linkedinConnections = pgTable(
  "linkedin_connections",
  {
    id: pk(),
    organizationId: orgId(),
    linkedinAccountId: uuid("linkedin_account_id").notNull(),
    providerId: text("provider_id").notNull(),
    name: text("name"),
    headline: text("headline"),
    profileUrl: text("profile_url"),
    chatId: text("chat_id"),
    enrollmentId: uuid("enrollment_id").unique(),
    connectedAt: tstz("connected_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.linkedinAccountId, t.organizationId], foreignColumns: [linkedinAccounts.id, linkedinAccounts.organizationId] }).onDelete("cascade"),
    // The migration writes `ON DELETE SET NULL (enrollment_id)`.
    foreignKey({ name: "linkedin_connections_enrollment_fk", columns: [t.enrollmentId, t.organizationId], foreignColumns: [campaignEnrollments.id, campaignEnrollments.organizationId] }).onDelete("set null"),
    unique("linkedin_connections_provider_account_uq").on(t.providerId, t.linkedinAccountId),
  ],
);

/** Sales Navigator search: a batch holds queries, each yields results. */
export const linkedinSearchBatches = pgTable(
  "linkedin_search_batches",
  {
    id: pk(),
    organizationId: orgId(),
    name: text("name").notNull(),
    kind: text("kind").notNull().default("single"),
    accountIds: jsonb("account_ids").$type<string[]>().default([]).notNull(),
    /** Uploaded CSV name, for kind=upload. */
    sourceFilename: text("source_filename"),
    /** Rows in the upload, including rows rejected before a query was created. */
    rowsTotal: integer("rows_total"),
    rowsRejected: integer("rows_rejected"),
    /** Per-row rejection reasons for the upload report. */
    rejections: jsonb("rejections").$type<Array<{ row: number; reason: string }>>(),
    /** Result limit and target campaign the batch was created with. New searches added later take them, even when every earlier search was removed. */
    maxResults: integer("max_results"),
    targetCampaignId: uuid("target_campaign_id"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    // The migration writes `ON DELETE SET NULL (target_campaign_id)`.
    foreignKey({ name: "linkedin_search_batches_target_campaign_fk", columns: [t.targetCampaignId, t.organizationId], foreignColumns: [campaigns.id, campaigns.organizationId] }).onDelete("set null"),
    unique("linkedin_search_batches_id_org_uq").on(t.id, t.organizationId),
    // listBatches() reads the organization's batches newest first.
    index("linkedin_search_batches_org_created_idx").on(t.organizationId, t.createdAt),
  ],
);

export const linkedinSearchQueries = pgTable(
  "linkedin_search_queries",
  {
    id: pk(),
    organizationId: orgId(),
    batchId: uuid("batch_id").notNull(),
    url: text("url").notNull(),
    companyName: text("company_name"),
    /** 1-based CSV row the query came from. */
    sourceRow: integer("source_row"),
    /** Manual reruns of a failed query. */
    rerunCount: integer("rerun_count").notNull().default(0),
    status: text("status").$type<SearchStatus>().notNull().default("queued"),
    cursor: text("cursor"),
    totalCount: integer("total_count"),
    leadsFetched: integer("leads_fetched").notNull().default(0),
    /** Stop after this many results. */
    maxResults: integer("max_results").notNull().default(100),
    /** Campaign that found people are enrolled into. Null: leads only. */
    targetCampaignId: uuid("target_campaign_id"),
    /** Results that became or matched a lead (the rest had no public profile slug). */
    importedCount: integer("imported_count").notNull().default(0),
    pagesFetched: integer("pages_fetched").notNull().default(0),
    /** Consecutive provider failures that left the outcome unknown. */
    failures: integer("failures").notNull().default(0),
    /** Earliest time of the next page: the pacing gap or a retry backoff. */
    nextPageAt: tstz("next_page_at"),
    lastError: text("last_error"),
    currentAccountId: uuid("current_account_id"),
    /** Lease, not a RUNNING flag: a crashed worker's claim expires on its own. */
    leaseUntil: tstz("lease_until"),
    /** Written by each claim. Statements that end the claim filter with `heldSince`. */
    claimToken: uuid("claim_token"),
    startedAt: tstz("started_at"),
    completedAt: tstz("completed_at"),
    /** The MCP token of the agent that created the search; null when a person did. Agents cancel only these. */
    createdViaTokenId: uuid("created_via_token_id"),
    createdAt: createdAt(),
  },
  (t) => [
    // The migration writes `ON DELETE SET NULL (current_account_id)`.
    foreignKey({ name: "linkedin_search_queries_current_account_fk", columns: [t.currentAccountId, t.organizationId], foreignColumns: [linkedinAccounts.id, linkedinAccounts.organizationId] }).onDelete("set null"),
    foreignKey({ name: "linkedin_search_queries_batch_fk", columns: [t.batchId, t.organizationId], foreignColumns: [linkedinSearchBatches.id, linkedinSearchBatches.organizationId] }).onDelete("cascade"),
    // The migration writes `ON DELETE SET NULL (target_campaign_id)`.
    foreignKey({ name: "linkedin_search_queries_target_campaign_fk", columns: [t.targetCampaignId, t.organizationId], foreignColumns: [campaigns.id, campaigns.organizationId] }).onDelete("set null"),
    // The migration writes `ON DELETE SET NULL (created_via_token_id)`.
    foreignKey({ name: "linkedin_search_queries_created_via_token_fk", columns: [t.createdViaTokenId, t.organizationId], foreignColumns: [mcpTokens.id, mcpTokens.organizationId] }).onDelete("set null"),
    unique("linkedin_search_queries_id_org_uq").on(t.id, t.organizationId),
    check("linkedin_search_queries_status_ck", inList(t.status, SEARCH_STATUSES)),
    index("linkedin_search_queries_claim_idx").on(t.status, t.leaseUntil),
    // Dedupe within a batch; the application normalizes the URL first.
    uniqueIndex("linkedin_search_queries_batch_url_uq").on(t.batchId, t.url),
    index("linkedin_search_queries_batch_idx").on(t.batchId, t.status),
    // list() reads the organization's single searches newest first.
    index("linkedin_search_queries_org_created_idx").on(t.organizationId, t.createdAt),
  ],
);

export const linkedinSearchResults = pgTable(
  "linkedin_search_results",
  {
    id: pk(),
    organizationId: orgId(),
    queryId: uuid("query_id").notNull(),
    profileUrl: text("profile_url").notNull(),
    personId: uuid("person_id"),
    name: text("name"),
    headline: text("headline"),
    location: text("location"),
    networkDistance: text("network_distance"),
    raw: jsonb("raw").$type<unknown>(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ name: "linkedin_search_results_query_fk", columns: [t.queryId, t.organizationId], foreignColumns: [linkedinSearchQueries.id, linkedinSearchQueries.organizationId] }).onDelete("cascade"),
    // The migration writes `ON DELETE SET NULL (person_id)`.
    foreignKey({ name: "linkedin_search_results_person_fk", columns: [t.personId, t.organizationId], foreignColumns: [people.id, people.organizationId] }).onDelete("set null"),
    unique("linkedin_search_results_query_url_uq").on(t.queryId, t.profileUrl),
  ],
);

/**
 * Provider deliveries (Gmail Pub/Sub, Unipile webhooks): written first, then
 * processed from the table, so a crash or provider outage loses nothing.
 * Doubles as the retry queue; workers claim rows with a lease.
 */
export const inboundEvents = pgTable(
  "inbound_events",
  {
    id: pk(),
    /** Resolved from the account or mailbox at ingest. Null until resolved. */
    organizationId: uuid("organization_id"),
    /** gmail | unipile | edges | gtmapi | linkedapi */
    provider: text("provider").notNull(),
    /** Idempotency key from the provider. */
    providerEventKey: text("provider_event_key"),
    eventType: text("event_type").notNull(),
    /** Mailbox address or provider account id the event belongs to. */
    accountRef: text("account_ref"),
    payload: jsonb("payload").$type<unknown>().notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: tstz("next_attempt_at").defaultNow().notNull(),
    leaseUntil: tstz("lease_until"),
    log: jsonb("log").$type<Array<{ ts: string; level: string; message: string }>>().default([]).notNull(),
    processedAt: tstz("processed_at"),
    /** Admin replays of a failed delivery. The event key stays unique, so a replay re-queues this row and never adds one. */
    replayCount: integer("replay_count").notNull().default(0),
    lastReplayedAt: tstz("last_replayed_at"),
    /** The token of the claim that holds the row, new on each claim. A settle that no longer holds it changes nothing. */
    claimToken: uuid("claim_token"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("inbound_events_provider_key_uq")
      .on(t.provider, t.providerEventKey)
      .where(sql`${t.providerEventKey} is not null`),
    index("inbound_events_claim_idx").on(t.status, t.nextAttemptAt),
    index("inbound_events_org_status_idx").on(t.organizationId, t.provider, t.status, t.createdAt),
    check("inbound_events_replay_ck", sql`${t.replayCount} >= 0`),
    check("inbound_events_provider_ck", sql`${t.provider} in ('gmail', 'unipile', 'edges', 'gtmapi', 'linkedapi')`),
    check("inbound_events_status_ck", sql`${t.status} in ('pending', 'processing', 'done', 'failed', 'skipped')`),
  ],
);
