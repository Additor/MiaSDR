import { z } from "zod";
import { ANALYTICS_VIEWS, getAnalytics } from "@/contexts/analytics/application/analytics-queries";
import { analyticsDeps } from "@/contexts/analytics/infrastructure/composition";
import { getFailedAiJobs } from "@/contexts/conversations/ai/application/ai-job-ops";
import { aiJobOpsDeps } from "@/contexts/conversations/ai/infrastructure/ai-composition";
import { listIdentityExceptions } from "@/contexts/conversations/application/reply-handling";
import { replyHandlingDeps } from "@/contexts/conversations/infrastructure/reply-handling-composition";
import { listMailboxes } from "@/contexts/outreach/email/application/mailbox-management";
import { getSendPause } from "@/contexts/outreach/application/send-pause";
import { emailRulesDeps, mailboxDeps } from "@/contexts/outreach/infrastructure/composition";
import { listLinkedInAccountStatus } from "@/contexts/outreach/linkedin/application/linkedin-management";
import { linkedinManagementDeps } from "@/contexts/outreach/linkedin/infrastructure/linkedin-composition";
import { isOwnerOrAdmin } from "@/contexts/tenancy/domain/roles";
import { isOutboundPaused } from "@/shared/outbound-pause";
import { defineTool, READ_ONLY } from "./define";
import { fencedField, fitItems, iso, MAX_RESPONSE_TOKENS } from "./output";
import { countOf } from "@/shared/format-number";
import { toJson } from "@/shared/json";

/** A report's top-level lists cut to share the answer's budget, since an organization with many campaigns or days has long ones. */
function fitLists(data: Record<string, unknown>): { data: Record<string, unknown>; omitted: number } {
  const lists = Object.entries(data).filter(([, value]) => Array.isArray(value));
  let omitted = 0;
  const fitted = lists.map(([key, value]) => {
    const fit = fitItems(value as unknown[], MAX_RESPONSE_TOKENS / 2 / lists.length);
    omitted += fit.omitted;
    return [key, fit.items];
  });
  return { data: { ...data, ...Object.fromEntries(fitted) }, omitted };
}

export const getAnalyticsTool = defineTool({
  name: "get_analytics",
  title: "Get analytics",
  description: [
    "One analytics report, as the Analytics page shows it: `campaigns`, `channels` (mailboxes and LinkedIn accounts), `linkedin`, `replies` (reply types and suppressions) or `timeseries` (per day).",
    "Days are in the organization's time zone; without `from` and `to` the window is the last 30 days. Filter by `campaignId` or `linkedinAccountId`. A long `timeseries` window can exceed one answer; ask for a quarter at a time.",
  ].join(" "),
  scope: "mcp:read",
  annotations: READ_ONLY,
  input: z.object({
    view: z.enum(ANALYTICS_VIEWS),
    from: z.string().optional().describe("YYYY-MM-DD"),
    to: z.string().optional().describe("YYYY-MM-DD"),
    campaignId: z.string().optional(),
    linkedinAccountId: z.string().optional(),
    excludeArchived: z.boolean().optional(),
  }),
  output: z.object({
    view: z.enum(ANALYTICS_VIEWS),
    from: z.string(),
    to: z.string(),
    timeZone: z.string(),
    // The report shapes are the Analytics page's; the tool passes them through as JSON.
    data: z.record(z.string(), z.unknown()),
  }),
  async run({ actor }, input) {
    const { view, ...request } = input;
    const result = await getAnalytics(analyticsDeps(), actor, view, request);
    const { data, omitted } = fitLists(toJson(result.data));
    const structured = { view, from: result.scope.range.from, to: result.scope.range.to, timeZone: result.scope.timeZone, data };
    const cut = omitted > 0 ? ` ${omitted} rows left out to fit one answer; narrow it with a campaign or a shorter date range.` : "";
    return { summary: `The ${view} report from ${structured.from} to ${structured.to} (${structured.timeZone}).${cut}`, structured };
  },
});

export const getSendingHealthTool = defineTool({
  name: "get_sending_health",
  title: "Get sending health",
  description:
    "Whether sending is paused, each mailbox's status and use today, inbound mail waiting for a sender decision, and for an owner or admin each LinkedIn account's status and the failed AI jobs. Check it when sends stall or a reply got no AI draft.",
  scope: "mcp:read",
  annotations: READ_ONLY,
  input: z.object({}),
  output: z.object({
    paused: z.object({ organization: z.object({ at: z.string(), byName: z.string().nullable() }).nullable(), install: z.boolean() }),
    mailboxes: z.array(z.object({ id: z.string(), emailAddress: z.string(), status: z.string(), lastError: z.string().nullable(), sentToday: z.number(), dailySendLimit: z.number() })),
    linkedinAccounts: z.union([z.array(z.object({ id: z.string(), name: z.string().nullable(), status: z.string(), invitesToday: z.number(), dailyInviteLimit: z.number(), messagesToday: z.number(), dailyMessageLimit: z.number(), limitReachedUntil: z.string().nullable() })), z.literal("omitted")]),
    unmatchedSenders: z.object({ open: z.number(), latest: z.array(z.object({ channel: z.string(), sender: z.string().nullable(), reason: z.string(), at: z.string() })) }),
    failedAiJobs: z.union([z.object({ total: z.number(), latest: z.array(z.object({ kind: z.string(), lastError: z.string(), failedAt: z.string() })) }), z.literal("omitted")]),
  }),
  async run({ actor, out }) {
    const admin = isOwnerOrAdmin(actor.role);
    const [pause, mailboxes, linkedin, exceptions, failed] = await Promise.all([
      getSendPause(emailRulesDeps(), actor),
      listMailboxes(mailboxDeps(), actor),
      admin ? listLinkedInAccountStatus(linkedinManagementDeps(), actor) : null,
      listIdentityExceptions(replyHandlingDeps(), actor, "open"),
      admin ? getFailedAiJobs(aiJobOpsDeps(), actor) : null,
    ]);
    const recent = 5;
    const structured = {
      paused: { organization: pause ? { at: pause.at, byName: pause.byName } : null, install: isOutboundPaused() },
      mailboxes: mailboxes.map((m) => ({ id: m.id, emailAddress: m.emailAddress, status: m.status, lastError: m.lastError, sentToday: m.sentToday, dailySendLimit: m.dailySendLimit })),
      linkedinAccounts: linkedin ? linkedin.map((a) => ({ id: a.id, name: a.name, status: a.status, invitesToday: a.invitesToday, dailyInviteLimit: a.dailyInviteLimit, messagesToday: a.messagesToday, dailyMessageLimit: a.dailyMessageLimit, limitReachedUntil: iso(a.limitReachedUntil) })) : ("omitted" as const),
      unmatchedSenders: { open: exceptions.length, latest: exceptions.slice(0, recent).map((e) => ({ channel: e.channel, sender: fencedField(out, e.identityValue), reason: e.reason, at: e.createdAt.toISOString() })) },
      // A member may not read AI job failures; the field says so instead of looking empty.
      failedAiJobs: failed ? { total: failed.total, latest: failed.rows.slice(0, recent).map((j) => ({ kind: j.kind, lastError: j.lastError, failedAt: j.failedAt.toISOString() })) } : ("omitted" as const),
    };
    const problems = [
      ...(structured.paused.organization || structured.paused.install ? ["Sending is paused."] : []),
      ...(structured.mailboxes.length === 0 ? ["No mailbox is connected, so no campaign email can send."] : []),
      ...structured.mailboxes.filter((m) => m.status !== "connected").map((m) => `Mailbox ${m.emailAddress} is ${m.status}.`),
      ...(linkedin ?? []).filter((a) => a.status !== "connected").map((a) => `LinkedIn account ${a.name ?? a.id} is ${a.status}.`),
      ...(exceptions.length > 0 ? [`${countOf(exceptions.length, "inbound message")} ${exceptions.length === 1 ? "waits" : "wait"} for a sender decision.`] : []),
      ...(failed && failed.total > 0 ? [`${countOf(failed.total, "AI job")} failed.`] : []),
    ];
    return { summary: problems.length > 0 ? problems.join("\n") : "Sending looks healthy.", structured };
  },
});
