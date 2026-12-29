import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import { db, type DbTx } from "@/platform/db/client";
import { channelSettings, threads, drafts, linkedinAccounts, mcpTokens, people, conversations, sendAttempts } from "@/platform/db/schema";
import { ConflictError, NotFoundError } from "@/shared/errors";
import type { LinkedInReplyContext, LinkedInReplyStore } from "../application/linkedin-reply-ports";
import { replyBlock, replyGapSeconds } from "../domain/linkedin-reply";
import { IN_FLIGHT_DRAFT_STATUSES } from "../domain/draft-status";
import { draftCanBecome, draftIn } from "./reply-store-shared";
import { isDoNotContact } from "@/contexts/people/infrastructure/reachability";
import { violatedConstraint } from "@/platform/db/errors";
import { countMessagesToday, disconnectLinkedInAccount, pauseLinkedInAccount } from "@/contexts/outreach/linkedin/infrastructure/linkedin-account-state";
import { isUuid } from "@/shared/uuid";
import { lockAgentSend } from "@/contexts/agent-access/infrastructure/mcp-policy-reader";
import { attemptOrigin, checkAgentReply } from "./agent-reply-gate";
import { attemptOfAnotherDraft, failAttempt, listUnsettledAttempts, markAttemptUncertain, noteAttemptChecked, settleSent, toAttempt, type LinkedInSnapshot } from "./reply-attempt-ledger";
import { checkAccountReady, checkDraftCurrent, checkNoneInFlight, checkConversationOpen, checkReplyText, checkThreadWritable, REPLY_REFUSALS, replyRefusal, staleDraftRefusal } from "../domain/reply-send";

type Tx = DbTx;

function contextFor(attempt: typeof sendAttempts.$inferSelect): LinkedInReplyContext {
  const snap = attempt.request as LinkedInSnapshot;
  return {
    attempt: toAttempt(attempt),
    organizationId: attempt.organizationId,
    draftId: attempt.draftId,
    threadId: snap.threadId,
    conversationId: snap.conversationId,
    personId: snap.personId,
    accountId: snap.accountId,
    providerAccountId: snap.providerAccountId,
    chat: snap.chat,
    member: snap.member ?? null,
    slug: snap.slug ?? null,
    text: snap.text,
    draftWrittenAt: snap.draftWrittenAt ? new Date(snap.draftWrittenAt) : null,
    operation: attempt.providerOperationId && attempt.providerOperationAccount ? { id: attempt.providerOperationId, account: attempt.providerOperationAccount } : null,
  };
}

/** When this revision's text was written. Every write to a draft moves `updated_at`, a failed attempt included, so a retry reads the moment the first attempt recorded. */
async function draftWrittenMoment(tx: Tx, draft: typeof drafts.$inferSelect): Promise<string> {
  const [first] = await tx
    .select({ request: sendAttempts.request })
    .from(sendAttempts)
    .where(and(eq(sendAttempts.organizationId, draft.organizationId), eq(sendAttempts.draftId, draft.id), sql`(${sendAttempts.request}->>'revision')::int = ${draft.revision}`))
    .orderBy(asc(sendAttempts.createdAt))
    .limit(1);
  return (first?.request as LinkedInSnapshot | undefined)?.draftWrittenAt ?? draft.updatedAt.toISOString();
}

async function usage(tx: Tx | typeof db, account: { id: string; providerAccountId: string }, now: Date) {
  const usedToday = await countMessagesToday(account, now, tx);
  // Gap: the newest attempt of any size, including one that failed, so a burst of retries does not get through.
  const [latest] = await tx
    .select({ last: sql<Date | null>`max(${sendAttempts.createdAt})` })
    .from(sendAttempts)
    .where(and(eq(sendAttempts.provider, "linkedin"), eq(sendAttempts.accountRef, account.id)));
  return { usedToday, lastAttemptAt: latest.last ? new Date(latest.last) : null };
}

async function gapFor(tx: Tx | typeof db, organizationId: string): Promise<number> {
  const [row] = await tx.select({ values: channelSettings.values }).from(channelSettings).where(and(eq(channelSettings.organizationId, organizationId), eq(channelSettings.channel, "linkedin")));
  return replyGapSeconds(row?.values ?? null);
}

/** A draft a person or an agent typed. `createManualDraft` marks it `source: "manual"`. */
const typedDraft = (request: unknown): boolean => (request as { source?: string } | null)?.source === "manual";

export const drizzleLinkedInReplyStore: LinkedInReplyStore = {
  async begin(input) {
    const result = await db.transaction(async (tx) => {
      // The conversation row serializes every reply to one chat: double clicks, two tabs, two workers. FOR UPDATE, as on
      // email, holds back an ingest's message insert (docs/database.md, "Lock modes").
      const [conv] = await tx
        .select({ id: threads.id, conversationId: threads.conversationId, channel: threads.channel, status: threads.status, accountRef: threads.accountRef, chat: threads.providerThreadId, member: threads.providerContactId })
        .from(threads)
        .where(and(eq(threads.id, input.threadId), eq(threads.organizationId, input.organizationId)))
        .for("update");
      if (!conv) throw new NotFoundError("Conversation not found");

      const [existing] = await tx
        .select({ attempt: sendAttempts, threadId: drafts.threadId })
        .from(sendAttempts)
        .innerJoin(drafts, eq(drafts.id, sendAttempts.draftId))
        .where(and(eq(sendAttempts.organizationId, input.organizationId), eq(sendAttempts.idempotencyKey, input.idempotencyKey)));
      if (existing) {
        if (existing.threadId !== conv.id) throw new ConflictError("This idempotency key belongs to another conversation.");
        // A key names one send of one draft, so another draft must not read that send's outcome as its own.
        if (input.draft && attemptOfAnotherDraft(existing.attempt, input.draft.id)) throw new ConflictError("This idempotency key belongs to another draft.");
        return { kind: "replay" as const, attempt: toAttempt(existing.attempt) };
      }

      // The checks run in the order of docs/decisions.md, "Reply send rules".
      const [conversation] = await tx.select({ personId: conversations.personId, workflowState: conversations.workflowState, version: conversations.contextVersion }).from(conversations).where(eq(conversations.id, conv.conversationId));
      checkConversationOpen(conversation, "linkedin");
      checkThreadWritable(conv, "linkedin");
      // checkThreadWritable refused a conversation without one.
      const chat = conv.chat as string;

      const [inFlight] = await tx
        .select({ id: drafts.id, status: drafts.status })
        .from(drafts)
        .where(and(eq(drafts.threadId, conv.id), draftIn(IN_FLIGHT_DRAFT_STATUSES)))
        .limit(1);
      checkNoneInFlight(inFlight, input.draft?.id ?? null, "linkedin");

      // A draft the person approves must still be the current one: not edited, not replaced, not older than the last message.
      let target: typeof drafts.$inferSelect | null = null;
      if (input.draft) {
        const [row] = await tx
          .select()
          .from(drafts)
          .where(and(eq(drafts.id, input.draft.id), eq(drafts.organizationId, input.organizationId), eq(drafts.threadId, conv.id), eq(drafts.channel, "linkedin")))
          .for("update");
        if (!row) throw new NotFoundError("Draft not found");
        const outdated = checkDraftCurrent(row, { revision: input.draft.revision, contextVersion: conversation.version }, "linkedin");
        if (outdated) {
          await tx.update(drafts).set({ status: "stale", error: outdated }).where(and(eq(drafts.id, row.id), eq(drafts.status, "awaiting_review")));
          return { kind: "stale" as const, reason: outdated };
        }
        target = row;
      }
      // An agent sends the saved draft as it stands; a person sends the text in the composer.
      if (input.via && !target) throw new NotFoundError("Draft not found");
      const text = checkReplyText(input.via ? (target?.editedBodyText ?? target?.aiBodyText ?? "") : (input.text ?? ""), "linkedin");

      // A member removal takes this lock, then the account row. An agent's reply takes them in the same order, so the two wait instead of deadlocking.
      if (input.via) await lockAgentSend(tx, input.organizationId);
      const [account] = await tx.select().from(linkedinAccounts).where(and(eq(linkedinAccounts.id, conv.accountRef), eq(linkedinAccounts.organizationId, input.organizationId))).for("update");
      if (!account) throw replyRefusal("no_account", "linkedin");
      const used = await usage(tx, account, input.now);
      checkAccountReady(replyBlock(input.now, { status: account.status, limitReachedUntil: account.limitReachedUntil, dailyMessageLimit: account.dailyMessageLimit }, { ...used, gapSeconds: await gapFor(tx, input.organizationId) }));
      if (input.via) {
        await checkAgentReply(tx, {
          organizationId: input.organizationId,
          via: input.via,
          actorUserId: input.actorUserId,
          channel: "linkedin",
          threadId: conv.id,
          conversationId: conv.conversationId,
          personId: conversation.personId,
          providerThreadId: chat,
          accountRef: account.id,
          cc: [],
          now: input.now,
        });
      }

      // A refused earlier attempt left its text in an open draft. The new text replaces it. An agent's draft goes out
      // unchanged, at the revision it was approved at.
      const [open] = target
        ? [target]
        : await tx
            .select()
            .from(drafts)
            .where(and(eq(drafts.threadId, conv.id), eq(drafts.channel, "linkedin"), eq(drafts.status, "awaiting_review")))
            .orderBy(desc(drafts.createdAt))
            .limit(1)
            .for("update");
      let draftId: string;
      let revision: number;
      let draftWrittenAt: string | null = null;
      if (input.via && target) {
        draftId = target.id;
        revision = target.revision;
        draftWrittenAt = await draftWrittenMoment(tx, target);
      } else if (open) {
        // The text is the sender's now: a person's replaces an agent's, so the agent badge goes with it.
        const [updated] = await tx
          .update(drafts)
          .set({ editedBodyText: text, revision: open.revision + 1, error: null, expectedContextVersion: conversation.version, writtenViaTokenId: input.via?.tokenId ?? null }).where(and(eq(drafts.id, open.id), eq(drafts.status, "awaiting_review"))).returning({ revision: drafts.revision });
        draftId = open.id;
        revision = updated.revision;
      } else {
        const [created] = await tx
          .insert(drafts)
          .values({
            organizationId: input.organizationId,
            conversationId: conv.conversationId,
            threadId: conv.id,
            expectedContextVersion: conversation.version,
            channel: "linkedin",
            editedBodyText: text,
            status: "awaiting_review",
            provider: "human",
            request: { source: "manual", createdBy: input.actorUserId },
            writtenViaTokenId: input.via?.tokenId ?? null,
          })
          .returning({ id: drafts.id, revision: drafts.revision });
        draftId = created.id;
        revision = created.revision;
      }

      const snapshot: LinkedInSnapshot = {
        channel: "linkedin",
        text,
        chat,
        member: conv.member,
        slug: (await tx.select({ slug: people.linkedinSlug }).from(people).where(eq(people.id, conversation.personId)))[0]?.slug ?? null,
        draftWrittenAt,
        accountId: account.id,
        providerAccountId: account.providerAccountId,
        threadId: conv.id,
        conversationId: conv.conversationId,
        personId: conversation.personId,
        revision,
        expectedContextVersion: conversation.version,
      };
      const [attempt] = await tx
        .insert(sendAttempts)
        .values({ organizationId: input.organizationId, draftId, idempotencyKey: input.idempotencyKey, status: "sending", actorUserId: input.actorUserId, ...attemptOrigin(input.via), provider: "linkedin", accountRef: account.id, request: snapshot })
        .returning();
      await tx.update(drafts).set({ status: "sending", error: null }).where(and(eq(drafts.organizationId, input.organizationId), eq(drafts.id, draftId), draftCanBecome("sending")));
      return { kind: "started" as const, attempt };
    }).catch((error: unknown) => {
      // A writer that skipped the conversation lock put another draft of the chat in flight first.
      if (violatedConstraint(error, "23505") === "drafts_one_in_flight_uq") throw new ConflictError("Another reply in this chat started sending first. Reload the chat.");
      throw error;
    });
    if (result.kind === "stale") throw staleDraftRefusal(result.reason, "linkedin");
    if (result.kind === "replay") return result;
    return { kind: "started", send: contextFor(result.attempt) };
  },

  async checkBlockers(send, now) {
    if (await isDoNotContact(db, send.organizationId, send.personId)) return { reason: "do_not_contact", message: "This person is marked do not contact. The reply was not sent." };
    const [account] = await db.select().from(linkedinAccounts).where(and(eq(linkedinAccounts.organizationId, send.organizationId), eq(linkedinAccounts.id, send.accountId)));
    // Pause and connection state only: the cap and the gap were applied by the claim.
    const block = account ? replyBlock(now, { status: account.status, limitReachedUntil: account.limitReachedUntil, dailyMessageLimit: Number.MAX_SAFE_INTEGER }, { usedToday: 0, lastAttemptAt: null, gapSeconds: 0 }) : { reason: "not_connected" as const, message: "This LinkedIn account no longer exists." };
    if (block && (block.reason === "not_connected" || block.reason === "paused")) return { reason: block.reason, message: `${block.message} The reply was not sent.` };
    return null;
  },

  markSent: settleSent,

  async markFailed(send, error) {
    await failAttempt({ id: send.attempt.id, draftId: send.draftId }, error, "awaiting_review");
  },

  async markUncertain(send, error) {
    await markAttemptUncertain({ id: send.attempt.id, draftId: send.draftId }, error);
  },

  async markSubmitted(send, operation) {
    await db.update(sendAttempts).set({ providerOperationId: operation, providerOperationAccount: send.providerAccountId }).where(and(eq(sendAttempts.organizationId, send.organizationId), eq(sendAttempts.id, send.attempt.id), eq(sendAttempts.status, "sending")));
  },

  async listSubmitted(limit) {
    const rows = await db
      .select()
      .from(sendAttempts)
      .where(and(eq(sendAttempts.provider, "linkedin"), eq(sendAttempts.status, "sending"), isNotNull(sendAttempts.providerOperationId)))
      .orderBy(sendAttempts.updatedAt)
      .limit(limit);
    return rows.map((a) => {
      const send = contextFor(a);
      return { send: { ...send, operation: send.operation as { id: string; account: string } }, startedAt: a.createdAt };
    });
  },

  async noteRead(send, now) {
    await db.update(sendAttempts).set({ updatedAt: now }).where(and(eq(sendAttempts.organizationId, send.organizationId), eq(sendAttempts.id, send.attempt.id), eq(sendAttempts.status, "sending")));
  },

  async noteChecked(send, now) {
    await noteAttemptChecked(send.attempt.id, now);
  },

  async pauseAccount(send, until) {
    await pauseLinkedInAccount(db, send.accountId, until);
  },

  async disconnectAccount(send, error) {
    await disconnectLinkedInAccount(db, send.accountId, error);
  },

  async panel(organizationId, threadId, now) {
    const [head] = await db
      .select({
        id: threads.id,
        channel: threads.channel,
        status: threads.status,
        accountRef: threads.accountRef,
        chat: threads.providerThreadId,
        workflowState: conversations.workflowState,
        personId: people.id,
        name: people.fullName,
        firstName: people.firstName,
      })
      .from(threads)
      .innerJoin(conversations, eq(conversations.id, threads.conversationId))
      .innerJoin(people, eq(people.id, conversations.personId))
      .where(and(eq(threads.organizationId, organizationId), eq(threads.id, threadId)));
    if (!head) return null;
    if (head.channel !== "linkedin") return null;

    const [account] = isUuid(head.accountRef) ? await db.select().from(linkedinAccounts).where(and(eq(linkedinAccounts.id, head.accountRef), eq(linkedinAccounts.organizationId, organizationId))) : [];
    const dnc = await isDoNotContact(db, organizationId, head.personId);
    const used = account ? await usage(db, account, now) : { usedToday: 0, lastAttemptAt: null };
    const block = account ? replyBlock(now, { status: account.status, limitReachedUntil: account.limitReachedUntil, dailyMessageLimit: account.dailyMessageLimit }, { ...used, gapSeconds: 0 }) : null;
    // The gap is a few seconds and clears by itself, so the panel does not show it.
    const issue = !account
      ? "No LinkedIn account is connected for this chat."
      : head.workflowState === "closed"
        ? REPLY_REFUSALS.handling_closed.text()
        : head.status !== "active"
          ? REPLY_REFUSALS.conversation_closed.text()
          : !head.chat
            ? REPLY_REFUSALS.no_chat.text()
            : (block?.message ?? null);

    // The newest draft that was not discarded. A stale one stays visible, flagged, until a person replaces or discards it;
    // a sent one is history and shows nothing.
    const [newest] = await db
      .select()
      .from(drafts)
      .where(and(eq(drafts.organizationId, organizationId), eq(drafts.threadId, threadId), eq(drafts.channel, "linkedin"), sql`${drafts.status} <> 'discarded'`))
      .orderBy(desc(drafts.createdAt))
      .limit(1);
    const draft = newest && ["awaiting_review", "sending", "delivery_uncertain", "stale"].includes(newest.status) ? newest : null;
    // The agent's token, named as the email panel names it, until a person edits the text.
    const [running] = draft?.status === "sending" ? await db.select({ id: sendAttempts.id }).from(sendAttempts).where(and(eq(sendAttempts.organizationId, organizationId), eq(sendAttempts.draftId, draft.id), eq(sendAttempts.status, "sending"), isNotNull(sendAttempts.providerOperationId))).limit(1) : [];
    const [token] = draft?.writtenViaTokenId
      ? await db.select({ name: mcpTokens.name }).from(mcpTokens).where(and(eq(mcpTokens.id, draft.writtenViaTokenId), eq(mcpTokens.organizationId, organizationId)))
      : [];
    return {
      threadId,
      recipient: head.name ?? head.firstName,
      accountLabel: account?.name ?? account?.username ?? "LinkedIn account",
      issue,
      markedDone: head.workflowState === "closed",
      doNotContact: dnc,
      usedToday: used.usedToday,
      dailyLimit: account?.dailyMessageLimit ?? 0,
      draft: draft
        ? { id: draft.id, status: draft.status, text: draft.editedBodyText ?? draft.aiBodyText ?? "", error: draft.error, revision: draft.revision, source: typedDraft(draft.request) ? "manual" : "ai", writtenVia: token?.name ?? null, awaitingVendor: running !== undefined }
        : null,
    };
  },

  async listUnsettled(olderThan, limit) {
    const rows = await listUnsettledAttempts("linkedin", olderThan, limit);
    return rows.map((a) => ({ send: contextFor(a), status: a.status as "sending" | "delivery_uncertain", startedAt: a.createdAt }));
  },
};
