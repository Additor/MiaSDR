import { and, count, eq, sql } from "drizzle-orm";
import { db } from "@/platform/db/client";
import { identityExceptions } from "@/platform/db/schema";
import type { ActionQueue, ActionQueueCounts, ActionQueueExtras, QueueGroupPage, QueueItem, QueuePosition, WorkQueueStore } from "../application/work-queue-ports";
import { NO_TYPE_FILTER, QUEUE_GROUPS, QUEUE_SCOPES, encodeQueueCursor, type PickReviewKind, type QueueFilter, type QueueGroup, type QueueProblemKind, type QueueScope, type WaitingBasis } from "../domain/action-queue";
import { rowsOf, sqlValues } from "@/platform/db/sql-values";
import { recordOf } from "@/shared/record-of";
import { ANSWERING_DRAFT_STATUSES } from "../../domain/draft-status";
import { holdReasonOf } from "../../domain/reply-type";
import { doNotContactSql, suppressedSql } from "@/contexts/people/infrastructure/reachability";
import { must } from "@/shared/must";
import { stopReviewOpenSql } from "../../stopping/infrastructure/stop-review-sql";

/*
 * work-queue-read: the explicit read model of the Actions queue, built like `deals/infrastructure/crm-read.ts`.
 *
 * Tables it reads, and only these:
 *   conversations         r   (the rows: workflow state, next action time, last interaction)
 *   people          p   (name, lifecycle)
 *   reply_types     s   (the conversation's current reply type)
 *   drafts          d   (a draft to review, a failed or unconfirmed draft)
 *   ai_jobs         j   (a failed classification or draft job that still applies)
 *   reply_type_picks k  (the AI pick of the latest reply, and what it waits for)
 *   contact_policies, suppression_list (whether a stop request is still open)
 *   conversations   c   (the thread to open)
 *   tasks           t   (an open task takes a next_step conversation out of the queue; open tasks are counted by assignee)
 *   users           au  (the assignee's name)
 *   campaign_enrollments (the campaign filter)
 *   sends, campaigns (campaign sends the provider never confirmed)
 *   identity_exceptions (open unmatched senders)
 *
 * It is read only: no statement here writes. Every statement filters by organization. The rule behind a row's group and membership is `queueGroupOf` and `isInQueue` in
 * `domain/action-queue.ts`, and what an AI pick waits for is `pickReviewOf`; `action-queue.integration.test.ts` checks that
 * this SQL agrees with them. Membership reads `conversations.workflow_state` as the domain wrote it and works none of it out again.
 */

const date = (value: unknown) => (value === null || value === undefined ? null : new Date(value as string));

/**
 * One row per conversation that needs a person: `action_required`, or `waiting` with `next_action_at` due.
 * `grp` is the first match of problem, reply, ai_pick, follow_up, next_step. A `next_step` conversation with an
 * open task is left out, because the task already shows it. The list, the totals and the badges all read this. The snippet of
 * a row is not here: it reads message bodies, so it is read for the rows of one page only (`snippetsOf`).
 */
const queueRowsSql = (organizationId: string) => sql`
  select q.*,
    case q.grp when 'problem' then coalesce(q.pd_updated, q.fj_at, q.r_updated) when 'follow_up' then coalesce(q.next_action_at, q.inbound_at) else q.inbound_at end as waiting_at,
    case q.grp when 'problem' then 'failure' when 'follow_up' then 'due' else 'inbound' end as wait_basis
  from (
    select r.id as conversation_id, r.person_id, r.group_key, r.workflow_state, r.active_channel, r.next_action_at, r.reply_type_id,
           r.assigned_to, au.name as assignee_name,
           coalesce(r.last_inbound_at, r.last_interaction_at, r.created_at) as inbound_at, r.updated_at as r_updated,
           p.full_name, p.first_name, p.email, p.lifecycle, s.name as sub_name,
           pd.id as pd_id, pd.status as pd_status, pd.error as pd_error, pd.thread_id as pd_conv, pd.subject as pd_subject, pd.updated_at as pd_updated, pd.agent_token as pd_agent,
           rd.id as rd_id, rd.thread_id as rd_conv, rd.subject as rd_subject, rd.updated_at as rd_updated,
           fj.id as fj_id, fj.last_error as fj_error, fj.failed_at as fj_at,
           nk.id as k_id, case when st.review then 'stop_review' else nk.kind end as k_kind, nk.confidence as k_confidence, nk.ctx as k_ctx, nk.cat as k_cat, nk.sub_name as k_sub, nk.hold_reason as k_hold,
           cv.id as conv_id,
           case
             when pd.id is not null or fj.id is not null then 'problem'
             when rd.id is not null then 'reply'
             when st.review or nk.kind is not null then 'ai_pick'
             when r.workflow_state = 'waiting' then 'follow_up'
             else 'next_step'
           end as grp,
           exists (select 1 from tasks t where t.conversation_id = r.id and not t.is_completed) as has_task
    from conversations r
    join people p on p.id = r.person_id
    left join reply_types s on s.id = r.reply_type_id
    left join users au on au.id = r.assigned_to
    left join lateral (
      select d.id, d.status, d.error, d.thread_id, d.subject, d.updated_at,
        -- The token name when an agent's send is the one left unconfirmed, so the row says who sent it.
        (select t.name from send_attempts sa join mcp_tokens t on t.id = sa.mcp_token_id
          where sa.draft_id = d.id and sa.origin = 'agent' and sa.status = 'delivery_uncertain' limit 1) as agent_token,
        exists (select 1 from send_attempts sa where sa.draft_id = d.id and sa.origin = 'agent' and sa.status = 'delivery_uncertain') as agent_uncertain
      from drafts d
      where d.conversation_id = r.id and d.status in ('failed', 'delivery_uncertain') order by d.updated_at desc limit 1
    ) pd on true
    left join lateral (
      select d.id, d.thread_id, d.subject, d.updated_at from drafts d
      where d.conversation_id = r.id and d.status = 'awaiting_review' order by d.updated_at desc limit 1
    ) rd on true
    left join lateral (
      select j.id, j.last_error, j.failed_at from ai_jobs j
      where j.organization_id = r.organization_id and j.status = 'failed' and r.latest_inbound_message_id is not null
        and (
          (j.kind = 'classification' and j.entity_type = 'message' and j.entity_id = r.latest_inbound_message_id
            and not exists (select 1 from reply_type_picks c where c.conversation_id = r.id and c.message_id = r.latest_inbound_message_id and c.status <> 'stale'))
          or (j.kind = 'initial_draft' and j.entity_type = 'classification'
            and exists (select 1 from reply_type_picks c where c.id = j.entity_id and c.conversation_id = r.id and c.message_id = r.latest_inbound_message_id
                          and c.expected_context_version = r.context_version and c.status not in ('stale', 'rejected')))
        )
        and not exists (select 1 from drafts d where d.conversation_id = r.id and d.status in ${sqlValues(ANSWERING_DRAFT_STATUSES)} and d.created_at >= j.created_at)
      order by j.failed_at desc limit 1
    ) fj on true
    left join lateral (
      -- A stop request waits on the reply, with or without a pick: its own words can ask before any pick reads it.
      select ${stopReviewOpenSql(sql`r.latest_inbound_message_id`)}
             and not (${doNotContactSql("p")} or (coalesce(r.active_channel, 'email') = 'email' and p.email is not null and ${suppressedSql("p")})) as review
    ) st on true
    left join lateral (
      -- The pick of the latest reply (a stale one only when nothing else exists), and what it waits for: pickReviewOf.
      select lp.id, lp.confidence, lp.ctx, lp.cat, lp.sub_name, lp.hold_reason,
             case
               when lp.held and lp.proposed_role is distinct from 'stop_request' and lp.proposed_name is not null then 'held'
             end as kind
      from (
        select k.id, k.confidence, k.expected_context_version as ctx, coalesce(k.applied_group_key, k.proposed_group_key) as cat, ks.name as sub_name,
               kp.name as proposed_name, kp.system_role as proposed_role, k.response->>'holdReason' as hold_reason,
               k.status = 'proposed' and k.expected_context_version = r.context_version as held
        from reply_type_picks k
        left join reply_types ks on ks.id = coalesce(k.applied_reply_type_id, k.proposed_reply_type_id)
        left join reply_types kp on kp.id = k.proposed_reply_type_id
        where k.conversation_id = r.id and k.message_id = r.latest_inbound_message_id
        order by (k.status = 'stale'), k.created_at desc limit 1
      ) lp
    ) nk on true
    left join lateral (
      select c.id from threads c where c.conversation_id = r.id order by (c.channel = r.active_channel) desc, c.updated_at desc limit 1
    ) cv on true
    where r.organization_id = ${organizationId}
      -- A person checks an agent's unconfirmed send, and a stop request that keeps refusing agents, whatever state the conversation
      -- is in: no one else may have seen it.
      and (r.workflow_state = 'action_required' or (r.workflow_state = 'waiting' and r.next_action_at <= now()) or pd.agent_uncertain or st.review)
  ) q
  where not (q.grp = 'next_step' and q.has_task)`;

/** Filters on the queue rows, without the action type. The totals use these alone. */
function queueConditions(filter: QueueFilter, actorUserId: string) {
  const parts = [sql`true`];
  if (filter.scope === "mine") parts.push(sql`q.assigned_to = ${actorUserId}`);
  else if (filter.scope === "unassigned") parts.push(sql`q.assigned_to is null`);
  else if (filter.scope === "others") parts.push(sql`q.assigned_to is not null and q.assigned_to <> ${actorUserId}`);
  if (filter.groupKey === NO_TYPE_FILTER) parts.push(sql`q.group_key is null`);
  else if (filter.groupKey) parts.push(sql`q.group_key = ${filter.groupKey}`);
  if (filter.channel) parts.push(sql`q.active_channel = ${filter.channel}`);
  if (filter.replyTypeId) parts.push(sql`q.reply_type_id = ${filter.replyTypeId}`);
  if (filter.campaignId) {
    // People currently enrolled in the campaign, email or LinkedIn (one enrollments table): a removed enrollment does not
    // count, every other status does. This is not the campaign that owns the conversation.
    parts.push(sql`exists (select 1 from conversations cr join campaign_enrollments ce on ce.person_id = cr.person_id and ce.organization_id = cr.organization_id where cr.id = q.conversation_id and ce.campaign_id = ${filter.campaignId} and ce.status <> 'removed')`);
  }
  if (filter.dueBefore) parts.push(sql`q.next_action_at <= ${filter.dueBefore.toISOString()}::timestamptz`);
  if (filter.dueAfter) parts.push(sql`q.next_action_at >= ${filter.dueAfter.toISOString()}::timestamptz`);
  return sql.join(parts, sql` and `);
}

const emptyCounts = (): Record<QueueGroup, number> => ({ reply: 0, follow_up: 0, ai_pick: 0, next_step: 0, problem: 0 });

async function queueTotals(organizationId: string, actorUserId: string, filter: QueueFilter): Promise<Record<QueueGroup, number>> {
  const rows = rowsOf<{ grp: QueueGroup; n: number }>(
    await db.execute(sql`select q.grp, count(*)::int as n from (${queueRowsSql(organizationId)}) q where ${queueConditions(filter, actorUserId)} group by q.grp`),
  );
  const totals = emptyCounts();
  for (const row of rows) totals[row.grp] = row.n;
  return totals;
}

/**
 * The start of the latest inbound message of each thread, on one line. The thread of a row is the one it opens, so the
 * caller passes `QueueItem.threadId`.
 */
async function snippetsOf(organizationId: string, threadIds: string[]): Promise<Map<string, string>> {
  if (threadIds.length === 0) return new Map();
  const rows = rowsOf<{ thread_id: string; snippet: string | null }>(
    await db.execute(sql`
      select distinct on (m.thread_id) m.thread_id,
             left(btrim(regexp_replace(m.body_text, '[[:space:]]+', ' ', 'g')), 140) as snippet
      from messages m
      where m.organization_id = ${organizationId} and m.thread_id in (${sql.join(threadIds.map((id) => sql`${id}::uuid`), sql`, `)}) and m.direction = 'inbound'
      order by m.thread_id, m.sent_at desc, m.id desc`),
  );
  return new Map(rows.flatMap((r) => (r.snippet ? [[r.thread_id, r.snippet] as const] : [])));
}

/** The start of the current text of each draft (the edited text when a person changed it), on one line, for the rows of a page. */
async function draftPreviewsOf(organizationId: string, draftIds: string[]): Promise<Map<string, string>> {
  if (draftIds.length === 0) return new Map();
  const rows = rowsOf<{ id: string; preview: string | null }>(
    await db.execute(sql`
      select d.id, left(btrim(regexp_replace(coalesce(d.edited_body_text, d.ai_body_text, ''), '[[:space:]]+', ' ', 'g')), 140) as preview
      from drafts d
      where d.organization_id = ${organizationId} and d.id in (${sql.join(draftIds.map((id) => sql`${id}::uuid`), sql`, `)})`),
  );
  return new Map(rows.flatMap((r) => (r.preview ? [[r.id, r.preview] as const] : [])));
}

/** A row of `queueRowsSql`: the problem draft in `pd_`, the draft to review in `rd_`, the failed job in `fj_`, the AI pick in `k_`. */
interface QueueRowSql {
  conversation_id: string;
  person_id: string;
  group_key: string | null;
  workflow_state: string;
  active_channel: string | null;
  next_action_at: unknown;
  assigned_to: string | null;
  assignee_name: string | null;
  full_name: string | null;
  first_name: string | null;
  email: string | null;
  lifecycle: "lead" | "contact";
  sub_name: string | null;
  pd_id: string | null;
  pd_status: string | null;
  pd_error: string | null;
  pd_conv: string | null;
  pd_subject: string | null;
  pd_updated: string | Date | null;
  pd_agent: string | null;
  rd_id: string | null;
  rd_conv: string | null;
  rd_subject: string | null;
  rd_updated: string | Date | null;
  fj_error: string | null;
  k_id: string | null;
  k_kind: PickReviewKind | null;
  k_confidence: string | number | null;
  k_ctx: string | number | null;
  k_cat: string | null;
  k_sub: string | null;
  k_hold: string | null;
  conv_id: string | null;
  grp: QueueGroup;
  waiting_at: string | Date;
  wait_basis: WaitingBasis;
}

function toQueueItem(r: QueueRowSql): QueueItem {
  const group = r.grp;
  const problemKind: QueueProblemKind | null =
    group !== "problem" ? null : r.pd_id ? (r.pd_status === "delivery_uncertain" ? "delivery_uncertain" : "draft_failed") : "job_failed";
  const problemMessage: Record<QueueProblemKind, string> = {
    draft_failed: r.pd_error ?? "The draft cannot be sent as written.",
    delivery_uncertain: `${r.pd_agent ? `An agent sent this with ${r.pd_agent}. ` : ""}${r.pd_error ?? "The provider never confirmed delivery."}`,
    job_failed: r.fj_error ?? "The AI job failed.",
  };
  const draftId = (r.pd_id ?? r.rd_id);
  const usesProblemDraft = problemKind === "draft_failed" || problemKind === "delivery_uncertain";
  return {
    conversationId: r.conversation_id,
    personId: r.person_id,
    group,
    personName: r.full_name ?? r.first_name ?? r.email,
    personLifecycle: r.lifecycle,
    threadId: ((usesProblemDraft ? r.pd_conv : r.rd_conv) ?? r.conv_id ?? null),
    groupKey: r.group_key,
    replyTypeName: r.sub_name,
    channel: r.active_channel,
    workflowState: r.workflow_state,
    assignee: r.assigned_to ? { id: r.assigned_to, name: r.assignee_name } : null,
    nextActionAt: date(r.next_action_at),
    snippet: null,
    waitingSince: { at: new Date(r.waiting_at), basis: r.wait_basis },
    draft: draftId
      ? usesProblemDraft || group === "reply"
        ? { draftId: (usesProblemDraft ? r.pd_id : r.rd_id) as string, status: usesProblemDraft ? must(r.pd_status, "the status of the draft that needs a fix") : "awaiting_review", subject: (usesProblemDraft ? r.pd_subject : r.rd_subject), updatedAt: new Date((usesProblemDraft ? r.pd_updated : r.rd_updated) as string), preview: null }
        : null
      : null,
    aiPick: r.k_kind
      ? { replyTypePickId: r.k_id, kind: r.k_kind, groupKey: r.k_cat, name: r.k_sub, confidence: r.k_confidence === null ? null : Number(r.k_confidence), contextVersion: Number(r.k_ctx ?? 0), unlocksCustomer: holdReasonOf(r.k_hold) === "protected_customer" }
      : null,
    problem: problemKind ? { kind: problemKind, message: problemMessage[problemKind] } : null,
  };
}

interface GroupCountSql {
  grp: QueueGroup;
  n: number;
  mine: number;
  unassigned: number;
  others: number;
  oldest_mine: string | Date | null;
  oldest_unassigned: string | Date | null;
  oldest_others: string | Date | null;
}

export const drizzleWorkQueueStore: WorkQueueStore = {
  async actionQueue(organizationId, { actorUserId, filter, limit, cursor }): Promise<ActionQueue> {
    const totals = await queueTotals(organizationId, actorUserId, filter);
    const wanted = QUEUE_GROUPS.filter((g) => (filter.group ? g === filter.group : true) && totals[g] > 0);
    const pages = await Promise.all(
      wanted.map(async (group): Promise<[QueueGroup, QueueGroupPage]> => {
        const after = cursor ? sql`and (q.waiting_at, q.conversation_id) > (${cursor.sortKey}::timestamptz, ${cursor.conversationId}::uuid)` : sql``;
        const rows = rowsOf<QueueRowSql & { sort_key: string }>(
          await db.execute(sql`
            select q.*, q.waiting_at::text as sort_key from (${queueRowsSql(organizationId)}) q
            where q.grp = ${group} and ${queueConditions(filter, actorUserId)} ${after}
            order by q.waiting_at asc, q.conversation_id asc limit ${limit + 1}`),
        );
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor = rows.length > limit && last ? encodeQueueCursor({ sortKey: last.sort_key, conversationId: last.conversation_id }) : null;
        return [group, { total: totals[group], items: page.map(toQueueItem), nextCursor }];
      }),
    );
    const groups = recordOf(QUEUE_GROUPS, (g): QueueGroupPage => ({ total: totals[g], items: [], nextCursor: null }));
    for (const [group, page] of pages) groups[group] = page;
    const snippets = await snippetsOf(organizationId, [...new Set(pages.flatMap(([, page]) => page.items.map((i) => i.threadId).filter((id): id is string => id !== null)))]);
    for (const [, page] of pages) for (const item of page.items) item.snippet = (item.threadId && snippets.get(item.threadId)) || null;
    const previews = await draftPreviewsOf(organizationId, [...new Set(pages.flatMap(([, page]) => page.items.flatMap((i) => (i.draft ? [i.draft.draftId] : []))))]);
    for (const [, page] of pages) for (const item of page.items) if (item.draft) item.draft.preview = previews.get(item.draft.draftId) ?? null;
    return { groups, total: QUEUE_GROUPS.reduce((sum, g) => sum + totals[g], 0) };
  },

  async actionQueueCounts(organizationId, actorUserId): Promise<ActionQueueCounts> {
    const [conversations, tasks] = await Promise.all([
      // One pass over the queue rows: the group totals, the scope totals and the oldest wait per scope. The oldest wait leaves
      // follow-ups out: a due time says how late a touch is, not how long a person has waited.
      db.execute(sql`
        select q.grp,
               count(*)::int as n,
               count(*) filter (where q.assigned_to = ${actorUserId})::int as mine,
               count(*) filter (where q.assigned_to is null)::int as unassigned,
               count(*) filter (where q.assigned_to <> ${actorUserId})::int as others,
               min(q.waiting_at) filter (where q.wait_basis in ('inbound', 'failure') and q.assigned_to = ${actorUserId}) as oldest_mine,
               min(q.waiting_at) filter (where q.wait_basis in ('inbound', 'failure') and q.assigned_to is null) as oldest_unassigned,
               min(q.waiting_at) filter (where q.wait_basis in ('inbound', 'failure') and q.assigned_to <> ${actorUserId}) as oldest_others
        from (${queueRowsSql(organizationId)}) q
        group by q.grp`),
      db.execute(sql`
        select count(*) filter (where t.assigned_to = ${actorUserId})::int as mine,
               count(*) filter (where t.assigned_to is null)::int as unassigned,
               count(*) filter (where t.assigned_to <> ${actorUserId})::int as others
        from tasks t
        where t.organization_id = ${organizationId} and not t.is_completed`),
    ]);
    const groupRows = rowsOf<GroupCountSql>(conversations);
    const byGroup = emptyCounts();
    const byScope = Object.fromEntries(QUEUE_SCOPES.map((scope) => [scope, 0])) as Record<QueueScope, number>;
    const oldestWaiting = Object.fromEntries(QUEUE_SCOPES.map((scope) => [scope, null])) as Record<QueueScope, Date | null>;
    for (const row of groupRows) {
      byGroup[row.grp] = Number(row.n);
      for (const scope of QUEUE_SCOPES) {
        byScope[scope] += Number(row[scope] ?? 0);
        const oldest = date(row[`oldest_${scope}`]);
        if (oldest && (!oldestWaiting[scope] || oldest < (oldestWaiting[scope]))) oldestWaiting[scope] = oldest;
      }
    }
    const [taskRow] = rowsOf<Record<QueueScope, number>>(tasks);
    const taskScopes = Object.fromEntries(QUEUE_SCOPES.map((scope) => [scope, Number(taskRow?.[scope] ?? 0)])) as Record<QueueScope, number>;
    const work = Object.fromEntries(QUEUE_SCOPES.map((scope) => [scope, byScope[scope] + taskScopes[scope]])) as Record<QueueScope, number>;
    return {
      total: QUEUE_GROUPS.reduce((sum, g) => sum + byGroup[g], 0),
      byGroup,
      byScope,
      tasks: taskScopes,
      work,
      oldestWaiting,
    };
  },

  async queuePosition(organizationId, { actorUserId, filter, conversationId }): Promise<QueuePosition | null> {
    const [row] = rowsOf<{ grp: QueueGroup; sort_key: string }>(
      await db.execute(sql`
        select q.grp, q.waiting_at::text as sort_key from (${queueRowsSql(organizationId)}) q
        where q.conversation_id = ${conversationId}::uuid and ${queueConditions(filter, actorUserId)}
          ${filter.group ? sql`and q.grp = ${filter.group}` : sql``}`),
    );
    return row ? { group: row.grp, cursor: { sortKey: row.sort_key, conversationId } } : null;
  },

  async actionQueueExtras(organizationId): Promise<ActionQueueExtras> {
    const [campaignSends, exceptions] = await Promise.all([
      db.execute(sql`
        select s.id as send_id, c.id as campaign_id, c.name as campaign_name, s.channel, p.full_name, p.first_name, p.email, s.claimed_at
        from sends s
        join campaign_enrollments e on e.id = s.enrollment_id
        join campaigns c on c.id = e.campaign_id
        join people p on p.id = e.person_id
        where s.organization_id = ${organizationId} and s.status = 'unknown'
        order by s.claimed_at desc limit 200`),
      db.select({ n: count() }).from(identityExceptions).where(and(eq(identityExceptions.organizationId, organizationId), eq(identityExceptions.status, "open"))),
    ]);
    return {
      uncertainCampaignSends: rowsOf<{ send_id: string; campaign_id: string; campaign_name: string; channel: string; full_name: string | null; first_name: string | null; email: string | null; claimed_at: string | Date }>(campaignSends).map((r) => ({
        sendId: r.send_id,
        campaignId: r.campaign_id,
        campaignName: r.campaign_name,
        channel: r.channel,
        personName: r.full_name ?? r.first_name ?? r.email,
        claimedAt: new Date(r.claimed_at),
      })),
      openIdentityExceptions: exceptions[0]?.n ?? 0,
    };
  },
};
