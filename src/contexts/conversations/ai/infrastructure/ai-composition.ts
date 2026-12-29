import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { mailboxProvider } from "@/contexts/outreach/infrastructure/composition";
import { linkedinGateways } from "@/contexts/outreach/linkedin/infrastructure/linkedin-composition";
import { aiFakeMode, languageModels } from "@/contexts/ai/infrastructure/composition";
import { env } from "@/shared/env";
import type { Job } from "@/platform/jobs/types";
import type { AiJobOpsDeps } from "../application/ai-job-ops";
import { AI_JOB_LEASE_MS, createAiJobs } from "../application/ai-jobs";
import type { ReplyAi, ReplyAiResolver } from "../application/ai-ports";
import { reconcileLinkedInReplies, type LinkedInReplyDeps } from "../../application/linkedin-reply";
import { reconcileReplies, type ReplyDeps } from "../../application/reply-management";
import { drizzleAiJobStore } from "./drizzle-ai-job-store";
import { drizzleLinkedInReplyStore } from "../../infrastructure/drizzle-linkedin-reply-store";
import { drizzleReplyStore } from "../../infrastructure/drizzle-reply-store";
import { FakeReplyAi } from "./fake-reply-ai";
import { createReplyAi } from "./reply-ai";
import { createLinkedInSentFinder } from "../../infrastructure/linkedin-sent-finder";
import { createSentFinder } from "../../infrastructure/sent-finder";
import { processGlobal } from "@/shared/process-global";

const globalForAi = processGlobal<{ __miasdrFakeAi?: FakeReplyAi }>();

/**
 * AI_PROVIDER=fake (demos and tests) answers for every organization with the keyword classifier and template drafts.
 * Otherwise the organization's configured language model runs the prompts; no model means null: AI is not configured.
 */
const REPLY_SETTLE_BUDGET_MS = 15_000;

export const replyAiResolver: ReplyAiResolver = {
  async forOrganization(organizationId): Promise<ReplyAi | null> {
    if (aiFakeMode()) return (globalForAi.__miasdrFakeAi ??= new FakeReplyAi());
    const model = await languageModels.forOrganization(organizationId);
    return model ? createReplyAi(model) : null;
  },
  status: (organizationId) => languageModels.status(organizationId),
};

/** The reply use cases that do not send. Its mailer looks in a mailbox and cannot send; `reply-send-composition.ts` builds the one that sends. */
export const replyDeps = (): ReplyDeps => ({
  store: drizzleReplyStore,
  ai: replyAiResolver,
  mailer: createSentFinder(mailboxProvider),
  now: () => new Date(),
  newToken: () => randomUUID(),
});

export const aiJobOpsDeps = (): AiJobOpsDeps => ({ jobs: drizzleAiJobStore, now: () => new Date() });

/** The LinkedIn reply use cases that do not send, with a port that looks at LinkedIn and cannot send. */
export const linkedinReplyDeps = (): LinkedInReplyDeps => ({
  store: drizzleLinkedInReplyStore,
  sender: createLinkedInSentFinder(linkedinGateways()),
  now: () => new Date(),
  aiStatus: (organizationId) => replyAiResolver.status(organizationId),
});

/** Registered once in the kernel registry. Always on: an organization without a key just sees `not_configured` in the tick report. */
export function conversationJobs(): Job[] {
  const deps = {
    jobs: drizzleAiJobStore,
    ai: replyAiResolver,
    now: () => new Date(),
    workerId: `${hostname()}:${process.pid}`,
    leaseMs: AI_JOB_LEASE_MS,
    notConfiguredDelayMs: 5 * 60_000,
    sweepsFailed: true,
  };
  const jobs = createAiJobs(deps);
  // Reconciling needs the mailbox, so it exists only when a mail adapter is selected. It looks, it never sends.
  if (env().MAILBOX_PROVIDER) {
    jobs.push({
      name: "conversations.reply-reconcile",
      failureKeys: [],
      async run() {
        const report = await reconcileReplies(replyDeps());
        return { processed: report.found, more: report.checked >= 25, detail: { checked: report.checked, uncertain: report.uncertain, waiting: report.waiting } };
      },
    });
  }
  // Looks in LinkedIn chats for replies with no recorded outcome. It never sends. Idle without a LinkedIn connection.
  jobs.push({
    name: "conversations.linkedin-reply-reconcile",
    failureKeys: [],
    async run(ctx) {
      // A vendor's outage must not use up the tick that every later job shares.
      const report = await reconcileLinkedInReplies(linkedinReplyDeps(), 25, Math.min(ctx.deadline, Date.now() + REPLY_SETTLE_BUDGET_MS));
      return { processed: report.found, more: report.checked >= 25, detail: { checked: report.checked, uncertain: report.uncertain, waiting: report.waiting } };
    },
  });
  return jobs;
}
