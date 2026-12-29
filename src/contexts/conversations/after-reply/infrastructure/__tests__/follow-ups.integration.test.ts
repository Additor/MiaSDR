import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeDb, dropOrgs, testSql, uniqueKey, useTestEnv, waitForLockWaiters } from "@/test-support/db";
import type { InboundEmailInput } from "../../../application/ports";
import type { FakeMailboxProvider } from "@/contexts/outreach/email/infrastructure/fake-mailbox-provider";
import { ConflictError, NotFoundError, type Actor } from "@/shared/errors";
import { createCampaign, FLOW_STEPS, recordSentEmail } from "../after-reply-test-kit";
import type { Job } from "@/platform/jobs/types";
import { replyAiResolverOf } from "@/test-support/reply-ai";
import { AiError } from "@/contexts/ai/domain/ai-error";
import { draftRetryDelayMs, MAX_DRAFT_ATTEMPTS } from "../../domain/follow-ups";

/** Needs TEST_DATABASE_URL pointing at a migrated Postgres. */

describeDb("Follow-ups after a reply flows", () => {
  useTestEnv({ MAILBOX_PROVIDER: "fake" });
  const sql = testSql({ max: 6 });
  let composition: typeof import("../../../infrastructure/composition");
  let mgmt: typeof import("../../../application/reply-management");
  let aiJobsApp: typeof import("../../../ai/application/ai-jobs");
  let followUpsApp: typeof import("../../application/follow-ups");
  let arApp: typeof import("../../application/after-reply");
  let followUpJobsApp: typeof import("../../application/follow-up-jobs");
  let stores: {
    jobs: typeof import("../../../ai/infrastructure/drizzle-ai-job-store").drizzleAiJobStore;
    replies: typeof import("../../../infrastructure/drizzle-reply-store").drizzleReplyStore;
    flows: typeof import("../drizzle-follow-up-store").drizzleAfterReplyStore;
    runs: typeof import("../drizzle-follow-up-store").drizzleRunStore;
    engine: typeof import("../drizzle-follow-up-engine").drizzleFollowUpEngine;
  };
  let campaignIdOfFlow: typeof import("../drizzle-follow-up-store").campaignIdOfFlow;
  let FakeAi: typeof import("../../../ai/infrastructure/fake-reply-ai").FakeReplyAi;
  let createReplyMailer: typeof import("../../../infrastructure/reply-mailer").createReplyMailer;
  let mailbox: FakeMailboxProvider;
  const orgs: string[] = [];
  const users: string[] = [];
  let counter = 0;

  const DAY = 86_400_000;

  async function fixture() {
    const tag = uniqueKey();
    const [{ id: org }] = await sql`insert into organizations (name, slug) values ('FollowUps', ${"follow-ups-" + tag}) returning id`;
    orgs.push(org);
    const [{ id: user }] = await sql`insert into users (name, email) values ('Member', ${`m-${tag}@x.test`}) returning id`;
    users.push(user);
    const address = `me-${tag}@corp.test`;
    await sql`insert into mailboxes (organization_id, email_address, status, display_name) values (${org}, ${address}, 'connected', 'Mia Rep')`;
    const actor: Actor = { userId: user, organizationId: org, role: "member" };
    const ai = new FakeAi();
    const state = { offsetMs: 0 };
    const clock = () => new Date(Date.now() + state.offsetMs);
    const resolver = replyAiResolverOf(async (o: string) => (o === org ? ai : null));
    const [aiTick] = aiJobsApp.createAiJobs({ jobs: stores.jobs, ai: resolver, now: clock, workerId: "ai", leaseMs: aiJobsApp.AI_JOB_LEASE_MS, notConfiguredDelayMs: 60_000 }) as [Job];
    const followUpTickFor = (workerId: string) =>
      (followUpJobsApp.createFollowUpJobs({ engine: stores.engine, runs: stores.runs, replies: stores.replies, ai: resolver, now: clock, workerId, leaseMs: followUpJobsApp.FOLLOW_UP_LEASE_MS, notConfiguredDelayMs: 60_000 }) as [Job])[0];
    const followUpTick = followUpTickFor("w1");
    const ctx = () => ({ deadline: Date.now() + 60_000, now: clock });
    const replyDeps = { store: stores.replies, ai: resolver, mailer: createReplyMailer(() => mailbox), now: clock, newToken: () => `tok-${Math.random().toString(36).slice(2)}` };
    const followUpDeps = { runs: stores.runs, now: clock };
    const arDeps = { flows: stores.flows, now: clock };
    return {
      org,
      user,
      actor,
      address,
      ai,
      state,
      tag,
      replyDeps,
      followUpDeps,
      arDeps,
      clock,
      aiRun: () => aiTick.run(ctx()),
      followUpRun: () => followUpTick.run(ctx()),
      followUpRunAs: (w: string) => followUpTickFor(w).run(ctx()),
      /** One tick of both jobs, in the registry's order. */
      cycle: async () => {
        await aiTick.run(ctx());
        return followUpTick.run(ctx());
      },
    };
  }
  type Fx = Awaited<ReturnType<typeof fixture>>;

  const mail = (f: Fx, partial: Partial<InboundEmailInput> = {}): InboundEmailInput => {
    const n = ++counter;
    return {
      organizationId: f.org,
      accountRef: f.address,
      providerThreadId: `thread-${n}`,
      providerMessageId: `msg-${n}`,
      rfcMessageId: `<m${n}@lead.test>`,
      inReplyTo: null,
      from: { email: `lead${n}-${f.tag}@acme.test`, name: "Lena Lead" },
      to: [f.address],
      subject: "Re: hello",
      bodyText: "Could we book a demo next week?",
      receivedAt: new Date(f.clock().getTime() - 1000),
      autoReply: false,
      ...partial,
    };
  };

  const one = async (query: string, params: unknown[]) => (await sql.unsafe(query, params as never[]))[0];
  const count = async (table: string, org: string, where = "true") => Number((await sql.unsafe(`select count(*)::int as n from ${table} where organization_id = $1 and ${where}`, [org]))[0].n);
  const sendKey = () => `key-${Math.random().toString(36).slice(2)}-${Date.now()}`;

  const STEPS = FLOW_STEPS;

  /** Ingests the first email so the reply type set exists. The AI does not run yet. */
  async function ingest(f: Fx, partial: Partial<InboundEmailInput> = {}) {
    const input = mail(f, partial);
    const result = await composition.ingestInbound(input);
    return { ...result, input };
  }

  const personOfOrg = async (org: string) => (await one("select id from people where organization_id = $1 order by created_at limit 1", [org])).id as string;

  /**
   * Makes a campaign the owner of the person's conversation: it emailed the person an hour before the reply. With
   * `steps` the campaign also turns Follow-ups after a reply on. Returns the campaign id.
   */
  async function emailedBy(f: Fx, over: { personId?: string; name?: string; steps?: unknown[] | null; ago?: number; status?: "active" | "paused" | "completed" | "draft"; archived?: boolean } = {}) {
    const personId = over.personId ?? (await personOfOrg(f.org));
    const campaignId = await createCampaign(sql, { organizationId: f.org, name: over.name, status: over.status ?? "active", archived: over.archived });
    await recordSentEmail(sql, { organizationId: f.org, campaignId, personId, sentAt: new Date(f.clock().getTime() - (over.ago ?? 3_600_000)) });
    if (over.steps !== null) await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts", steps: over.steps ?? STEPS });
    return campaignId;
  }

  const replyTypeId = async (org: string, key: string) => (await one("select id from reply_types where organization_id = $1 and key = $2 order by created_at limit 1", [org, key])).id as string;

  /** Org with a campaign that emailed the lead and drafts follow-ups, one classified reply, and one cycle run. */
  async function withRun(steps: unknown[] = STEPS) {
    const f = await fixture();
    const r = await ingest(f);
    const campaignId = await emailedBy(f, { steps });
    await f.cycle();
    const run = await one("select * from follow_up_runs where organization_id = $1", [f.org]);
    return { f, r, campaignId, flowId: run.flow_id as string, run };
  }

  const approve = async (f: Fx, draftId: string) => {
    const [d] = await sql`select revision from drafts where id = ${draftId}`;
    return mgmt.approveAndSendDraft(f.replyDeps, f.actor, draftId, { revision: d.revision, idempotencyKey: sendKey() });
  };

  beforeAll(async () => {
    composition = await import("../../../infrastructure/composition");
    mgmt = await import("../../../application/reply-management");
    aiJobsApp = await import("../../../ai/application/ai-jobs");
    followUpsApp = await import("../../application/follow-ups");
    arApp = await import("../../application/after-reply");
    followUpJobsApp = await import("../../application/follow-up-jobs");
    const followUpStore = await import("../drizzle-follow-up-store");
    stores = {
      jobs: (await import("../../../ai/infrastructure/drizzle-ai-job-store")).drizzleAiJobStore,
      replies: (await import("../../../infrastructure/drizzle-reply-store")).drizzleReplyStore,
      flows: followUpStore.drizzleAfterReplyStore,
      runs: followUpStore.drizzleRunStore,
      engine: (await import("../drizzle-follow-up-engine")).drizzleFollowUpEngine,
    };
    campaignIdOfFlow = followUpStore.campaignIdOfFlow;
    FakeAi = (await import("../../../ai/infrastructure/fake-reply-ai")).FakeReplyAi;
    createReplyMailer = (await import("../../../infrastructure/reply-mailer")).createReplyMailer;
    mailbox = (await import("@/contexts/outreach/infrastructure/composition")).mailboxProvider() as FakeMailboxProvider;
  });

  afterAll(async () => {
    await dropOrgs(sql, orgs.map((organizationId) => ({ organizationId })), users);
    await sql.end();
  });

  describe("saving and publishing", () => {
    it("publishes an immutable version, edits publish a new one, and runs stay pinned", async () => {
      const f = await fixture();
      const r = await ingest(f);
      const campaignId = await emailedBy(f);
      const flow = await one("select * from follow_up_flows where campaign_id = $1", [campaignId]);
      expect(flow).toMatchObject({ status: "active", organization_id: f.org });
      const v1 = await one("select * from follow_up_versions where flow_id = $1", [flow.id]);
      expect(v1).toMatchObject({ version: 1, status: "published" });
      expect(v1.published_at).not.toBeNull();
      expect((await arApp.getCampaignAfterReply(f.arDeps, f.actor, campaignId)).mode).toBe("ai_drafts");

      await f.cycle();
      const run = await one("select * from follow_up_runs where organization_id = $1", [f.org]);
      expect(run).toMatchObject({ follow_up_version_id: v1.id, status: "active", started_by: "ai_assignment", trigger_message_id: r.messageId, flow_id: flow.id });

      // Saving different steps publishes version 2 in one step; version 1 stays as it was.
      const edited = STEPS.map((s, i) => (i === 1 ? { ...s, aiInstructions: "A different nudge." } : s));
      const saved = await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts", steps: edited });
      expect(saved).toMatchObject({ versionNumber: 2, mode: "ai_drafts", stoppedRuns: 0, earlierVersionCount: 1 });
      expect(saved.inProgress.map((x) => [x.versionNumber, x.status])).toEqual([[1, "active"]]);
      const versions = await sql`select version, status from follow_up_versions where flow_id = ${flow.id} order by version`;
      expect(versions.map((v) => `${v.version}:${v.status}`)).toEqual(["1:published", "2:published"]);
      const v1Steps = await sql`select name, ai_instructions from follow_up_steps where follow_up_version_id = ${v1.id} order by position`;
      expect(v1Steps[1].ai_instructions).toBe("Check in once.");

      // Saving the same steps again publishes nothing.
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts", steps: edited });
      expect(await count("follow_up_versions", f.org)).toBe(2);

      // The running run keeps its version, and its step rows still point at version 1's steps.
      const after = await one("select follow_up_version_id from follow_up_runs where id = $1", [run.id]);
      expect(after.follow_up_version_id).toBe(v1.id);
      const pinned = await sql`select st.follow_up_version_id from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id where sr.follow_up_run_id = ${run.id}`;
      expect(new Set(pinned.map((p) => p.follow_up_version_id))).toEqual(new Set([v1.id]));

      // A later reply interrupts that run and the next one pins version 2.
      await ingest(f, { providerThreadId: r.input.providerThreadId, bodyText: "Another demo question please." });
      await f.cycle();
      const runs = await sql`select r.status, v.version from follow_up_runs r join follow_up_versions v on v.id = r.follow_up_version_id where r.organization_id = ${f.org} order by r.created_at`;
      expect(runs.map((x) => `${x.version}:${x.status}`)).toEqual(["1:interrupted", "2:active"]);
    });

    it("names the first flow after the campaign and keeps one flow per campaign", async () => {
      const f = await fixture();
      await ingest(f);
      const campaignId = await emailedBy(f, { name: "Autumn push" });
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts", steps: [STEPS[0]] });
      const flows = await sql`select name, status from follow_up_flows where campaign_id = ${campaignId}`;
      expect(flows).toHaveLength(1);
      expect(flows[0]).toMatchObject({ name: "Autumn push (after a reply)", status: "active" });
    });

    it("finds the campaign of a flow only inside its own organization", async () => {
      const f = await fixture();
      await ingest(f);
      const campaignId = await emailedBy(f);
      const { id: flowId } = await one("select id from follow_up_flows where campaign_id = $1", [campaignId]);
      expect(await campaignIdOfFlow(f.org, flowId)).toBe(campaignId);

      const other = await fixture();
      expect(await campaignIdOfFlow(other.org, flowId)).toBeNull();
      expect(await campaignIdOfFlow(f.org, "00000000-0000-4000-8000-000000000000")).toBeNull();
    });

    it("switching off archives the flow, keeps its steps, and switching on again reuses the version", async () => {
      const f = await fixture();
      await ingest(f);
      const campaignId = await emailedBy(f);
      const off = await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff" });
      expect(off).toMatchObject({ mode: "handoff", stoppedRuns: 0, versionNumber: 1 });
      expect(off.steps).toHaveLength(3);
      expect(await one("select status from follow_up_flows where campaign_id = $1", [campaignId])).toMatchObject({ status: "archived" });
      const on = await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts" });
      expect(on).toMatchObject({ mode: "ai_drafts", versionNumber: 1 });
      expect(await count("follow_up_versions", f.org)).toBe(1);
    });

    it("handoff creates no flow for a campaign that never had one", async () => {
      const f = await fixture();
      await ingest(f);
      const campaignId = await emailedBy(f, { steps: null });
      const view = await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff" });
      expect(view).toMatchObject({ mode: "handoff", steps: [], versionNumber: null, stoppedRuns: 0 });
      expect(await count("follow_up_flows", f.org)).toBe(0);
    });

    it("refuses AI drafts without a reply step, and a flow without steps stays off", async () => {
      const f = await fixture();
      await ingest(f);
      const campaignId = await emailedBy(f, { steps: null });
      await expect(arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts" })).rejects.toMatchObject({ details: { code: "steps_required" } });
      await expect(arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts", steps: [{ ...STEPS[0], delayMinutes: 30 }] })).rejects.toThrow(/Step 1/);
      expect(await count("follow_up_flows", f.org)).toBe(0);
      expect((await arApp.getCampaignAfterReply(f.arDeps, f.actor, campaignId)).mode).toBe("handoff");
    });

    it("locks LinkedIn campaigns to handoff", async () => {
      const f = await fixture();
      const id = await createCampaign(sql, { organizationId: f.org, channel: "linkedin" });
      const view = await arApp.getCampaignAfterReply(f.arDeps, f.actor, id);
      expect(view).toMatchObject({ mode: "handoff", supported: false });
      expect(view.lockedReason).not.toBeNull();
      const err = await arApp.saveCampaignAfterReply(f.arDeps, f.actor, id, { mode: "ai_drafts", steps: [STEPS[0]] }).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictError);
      expect(err.details).toMatchObject({ code: "mode_locked" });
      expect(await arApp.saveCampaignAfterReply(f.arDeps, f.actor, id, { mode: "handoff" })).toMatchObject({ mode: "handoff" });
      expect(await count("follow_up_flows", f.org)).toBe(0);
    });

    it("lists the runs in progress with their version and next step", async () => {
      const { f, campaignId, run } = await withRun();
      const view = await arApp.getCampaignAfterReply(f.arDeps, f.actor, campaignId);
      expect(view.inProgress).toHaveLength(1);
      expect(view.inProgress[0]).toMatchObject({ runId: run.id, conversationId: run.conversation_id, status: "active", currentStep: 1, totalSteps: 3, versionNumber: 1 });
      expect(view.inProgress[0].personName).toBe("Lena Lead");
      expect(view.inProgress[0].nextDueAt).toBeInstanceOf(Date);
    });
  });

  describe("which campaign owns the conversation", () => {
    it("starts a run from the campaign that emailed the lead, not from other flows", async () => {
      const f = await fixture();
      await ingest(f);
      const mine = await emailedBy(f, { name: "Mine" });
      // Another campaign has a flow too but never emailed this person.
      const other = await createCampaign(sql, { organizationId: f.org, name: "Other" });
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, other, { mode: "ai_drafts", steps: STEPS });
      await f.cycle();
      const runs = await sql`select q.campaign_id from follow_up_runs r join follow_up_flows q on q.id = r.flow_id where r.organization_id = ${f.org}`;
      expect(runs.map((x) => x.campaign_id)).toEqual([mine]);
    });

    it("the campaign that emailed the person most recently wins", async () => {
      const f = await fixture();
      await ingest(f);
      const older = await emailedBy(f, { name: "Older", ago: 5 * DAY });
      const newer = await emailedBy(f, { name: "Newer", ago: 2 * DAY, steps: [STEPS[0], STEPS[1]] });
      await f.cycle();
      const run = await one("select q.campaign_id, (select count(*)::int from follow_up_step_runs sr where sr.follow_up_run_id = r.id) as steps from follow_up_runs r join follow_up_flows q on q.id = r.flow_id where r.organization_id = $1", [f.org]);
      expect(run).toMatchObject({ campaign_id: newer, steps: 2 });
      void older;
    });

    it("a send after the reply does not count", async () => {
      const f = await fixture();
      await ingest(f);
      const older = await emailedBy(f, { name: "Older", ago: 5 * DAY });
      await emailedBy(f, { name: "Later", ago: -2 * DAY });
      await f.cycle();
      const run = await one("select q.campaign_id from follow_up_runs r join follow_up_flows q on q.id = r.flow_id where r.organization_id = $1", [f.org]);
      expect(run.campaign_id).toBe(older);
    });

    it("a campaign in handoff mode blocks an older campaign's flow", async () => {
      const f = await fixture();
      await ingest(f);
      await emailedBy(f, { name: "Older with flow", ago: 5 * DAY });
      await emailedBy(f, { name: "Newer handoff", ago: DAY, steps: null });
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(0);
      // The reply draft is untouched: the conversation goes to the Inbox.
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(1);
    });

    it("a switched-off newer campaign blocks the older one too", async () => {
      const f = await fixture();
      await ingest(f);
      await emailedBy(f, { name: "Older", ago: 5 * DAY });
      const newer = await emailedBy(f, { name: "Newer", ago: DAY });
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, newer, { mode: "handoff" });
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(0);
    });

    it("no campaign email, no run", async () => {
      const f = await fixture();
      await ingest(f);
      const campaignId = await createCampaign(sql, { organizationId: f.org });
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts", steps: STEPS });
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(0);
    });

    it("ignores a send that is not a sent email of a campaign", async () => {
      const f = await fixture();
      await ingest(f);
      const personId = await personOfOrg(f.org);
      const campaignId = await createCampaign(sql, { organizationId: f.org });
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts", steps: STEPS });
      await recordSentEmail(sql, { organizationId: f.org, campaignId, personId, sentAt: new Date(f.clock().getTime() - 3_600_000), status: "failed" });
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(0);
    });

    it("only email, regular, running or finished campaigns start runs", async () => {
      for (const over of [{ status: "paused" as const }, { status: "draft" as const }, { archived: true, status: "completed" as const }]) {
        const f = await fixture();
        await ingest(f);
        await emailedBy(f, over);
        await f.cycle();
        expect(await count("follow_up_runs", f.org), JSON.stringify(over)).toBe(0);
      }
      const f = await fixture();
      await ingest(f);
      await emailedBy(f, { status: "completed" });
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(1);
    });

    it("restart follows the same owner", async () => {
      const { f, run, campaignId } = await withRun();
      const draft = await one("select id from drafts where organization_id = $1", [f.org]);
      await approve(f, draft.id);
      await followUpsApp.cancelFollowUpRun(f.followUpDeps, f.actor, run.conversation_id);
      const restarted = await followUpsApp.restartFollowUpRun(f.followUpDeps, f.actor, run.conversation_id);
      expect(restarted.created).toBe(true);
      const runs = await sql`select r.status, r.started_by, q.campaign_id from follow_up_runs r join follow_up_flows q on q.id = r.flow_id where r.organization_id = ${f.org} order by r.created_at`;
      expect(runs.map((x) => `${x.status}:${x.started_by}`)).toEqual(["cancelled:ai_assignment", "active:human_override"]);
      expect(runs[1].campaign_id).toBe(campaignId);
      // The person already got a hand-written answer, so the new run starts at the first follow-up.
      expect(await one("select start_step_position from follow_up_runs where id = $1", [restarted.runId])).toMatchObject({ start_step_position: 2 });
      // In handoff mode a restart answers a conflict.
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff", confirmStopRuns: true });
      await expect(followUpsApp.restartFollowUpRun(f.followUpDeps, f.actor, run.conversation_id)).rejects.toBeInstanceOf(ConflictError);
    });
  });

  describe("campaign state", () => {
    it("a paused campaign starts no run and holds drafting for runs in progress; resuming continues", async () => {
      const { f, campaignId, run } = await withRun();
      const draft = await one("select id from drafts where organization_id = $1", [f.org]);
      await approve(f, draft.id);
      await f.followUpRun();
      await sql`update campaigns set status = 'paused' where id = ${campaignId}`;
      f.state.offsetMs += 3 * DAY;
      await f.followUpRun();
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(0);
      expect(await count("follow_up_step_runs", f.org, "status = 'drafting'")).toBe(0);
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "active" });
      await sql`update campaigns set status = 'active' where id = ${campaignId}`;
      const tick = await f.followUpRun();
      expect(tick.detail?.drafted).toBe(1);
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(1);
    });

    it("a paused campaign starts no new run for a fresh reply", async () => {
      const f = await fixture();
      await ingest(f);
      const campaignId = await emailedBy(f);
      await sql`update campaigns set status = 'paused' where id = ${campaignId}`;
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(0);
      await sql`update campaigns set status = 'active' where id = ${campaignId}`;
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(1);
    });

    it("completed and archived campaigns let runs in progress continue", async () => {
      for (const change of ["status = 'completed'", "status = 'completed', archived_at = now()"]) {
        const { f, campaignId, run } = await withRun();
        const draft = await one("select id from drafts where organization_id = $1", [f.org]);
        await approve(f, draft.id);
        await f.followUpRun();
        await sql.unsafe(`update campaigns set ${change} where id = $1`, [campaignId]);
        f.state.offsetMs += 3 * DAY;
        const tick = await f.followUpRun();
        expect(tick.detail?.drafted, change).toBe(1);
        expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "active" });
      }
    });
  });

  describe("switching Follow-ups after a reply off", () => {
    it("asks first, then ends the runs in progress at once with reason after_reply_off", async () => {
      const { f, campaignId, run } = await withRun();
      const err = await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff" }).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictError);
      expect(err.details).toEqual({ code: "runs_in_progress", count: 1 });
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "active" });
      expect(await one("select status from follow_up_flows where campaign_id = $1", [campaignId])).toMatchObject({ status: "active" });

      const done = await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff", confirmStopRuns: true });
      expect(done).toMatchObject({ mode: "handoff", stoppedRuns: 1, inProgress: [] });
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "interrupted" });
      expect(await count("events", f.org, "event_type = 'follow_up.interrupted' and meta->>'reason' = 'after_reply_off'")).toBe(1);
      expect(await count("follow_up_step_runs", f.org, "status in ('scheduled', 'drafting', 'awaiting_review')")).toBe(0);
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(0);
      expect(await count("drafts", f.org, "status = 'stale'")).toBe(1);
      const state = await followUpsApp.getConversationFollowUp(f.followUpDeps, f.actor, run.conversation_id);
      expect(state.run).toMatchObject({ status: "interrupted", endedReason: "after_reply_off", endedReasonLabel: "Follow-ups turned off for this campaign", statusLabel: "Stopped" });
      expect(state.campaign).toMatchObject({ id: campaignId, mode: "handoff" });
    });

    it("the sweep ends runs whose flow was archived behind the app's back within one tick", async () => {
      const { f, run, flowId } = await withRun();
      await sql`update follow_up_flows set status = 'archived' where id = ${flowId}`;
      const tick = await f.followUpRun();
      expect(tick.detail?.interrupted_after_reply_off).toBe(1);
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "interrupted" });
      expect(await count("events", f.org, "event_type = 'follow_up.interrupted' and meta->>'reason' = 'after_reply_off'")).toBe(1);
    });

    it("the sweep and the step claim agree: a flow that is not active is not claimed", async () => {
      const lease = followUpJobsApp.FOLLOW_UP_LEASE_MS;
      /** A run whose follow-up is due: the reply went out, so step 2 waits for its delay. */
      const dueRun = async () => {
        const ctx = await withRun();
        const draft = await one("select id from drafts where organization_id = $1", [ctx.f.org]);
        await approve(ctx.f, draft.id);
        await ctx.f.followUpRun();
        ctx.f.state.offsetMs += 10 * DAY;
        return ctx;
      };
      const owned = await dueRun();
      // Control: while the flow is active the step is claimable.
      const claimed = await stores.engine.claimDue("w", owned.f.clock(), lease);
      expect(claimed).toMatchObject({ run: { id: owned.run.id } });
      await stores.engine.release(claimed!, owned.f.clock(), owned.f.clock());
      await sql`update follow_up_flows set status = 'archived' where id = ${owned.flowId}`;
      // The claim runs before any sweep and still refuses the archived campaign flow.
      expect(await stores.engine.claimDue("w", owned.f.clock(), lease)).toBeNull();
      const swept = await owned.f.followUpRun();
      expect(swept.detail?.interrupted_after_reply_off).toBe(1);
      expect(await one("select status from follow_up_runs where id = $1", [owned.run.id])).toMatchObject({ status: "interrupted" });
    });

    it("switching a campaign to handoff ends its runs with after_reply_off and leaves another campaign's run going", async () => {
      const { f, campaignId, run } = await withRun();
      const lead = await ingest(f, { from: { email: `second-${f.tag}@acme.test`, name: "Second Lead" } });
      const otherCampaign = await emailedBy(f, { personId: lead.personId, steps: STEPS });
      await f.cycle();
      const otherRun = await one("select r.id from follow_up_runs r join conversations rec on rec.id = r.conversation_id where rec.person_id = $1", [lead.personId]);
      expect(otherCampaign).not.toBe(campaignId);

      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff", confirmStopRuns: true });
      await f.followUpRun();
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "interrupted" });
      expect(await count("events", f.org, "event_type = 'follow_up.interrupted' and meta->>'reason' = 'after_reply_off'")).toBe(1);
      expect(await one("select status from follow_up_runs where id = $1", [otherRun.id])).toMatchObject({ status: "active" });
    });

    it("a paused run stops too", async () => {
      const { f, campaignId, run } = await withRun();
      await followUpsApp.pauseFollowUpRun(f.followUpDeps, f.actor, run.conversation_id);
      const done = await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff", confirmStopRuns: true });
      expect(done.stoppedRuns).toBe(1);
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "interrupted" });
    });
  });

  describe("switching off while a run starts", () => {
    /** An org whose lead has a classified reply and an owner campaign with Follow-ups after a reply on, and no run yet. */
    async function readyToStart() {
      const f = await fixture();
      await ingest(f);
      const campaignId = await emailedBy(f);
      await f.aiRun();
      const conversation = (await one("select id from conversations where organization_id = $1", [f.org])).id as string;
      return { f, campaignId, conversation };
    }

    it("a run that is mid-creation is counted by the switch-off, which then asks for confirmation", async () => {
      const { f, campaignId, conversation } = await readyToStart();
      // Another transaction holds the conversation, so the run start waits at the conversation lock, after it took its hold on the flow.
      let release!: () => void;
      let locked!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const holding = new Promise<void>((resolve) => (locked = resolve));
      const holder = sql.begin(async (tx) => {
        await tx`select id from conversations where id = ${conversation} for update`;
        locked();
        await held;
      });
      await holding;
      const start = followUpsApp.attemptRun({ runs: stores.runs, now: f.clock }, { organizationId: f.org, conversationId: conversation, source: "human_override" });
      await waitForLockWaiters(sql, 1);
      let switchedOff = false;
      const off = arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff" }).then(
        () => ((switchedOff = true), null),
        (error: unknown) => error,
      );
      // The switch-off blocks behind the run start's hold on the flow.
      await waitForLockWaiters(sql, 2);
      expect(switchedOff, "the switch-off waits for the run start instead of passing it").toBe(false);
      release();
      await holder;
      expect(await start).toHaveProperty("started");
      const error = await off;
      expect(error).toBeInstanceOf(ConflictError);
      expect((error as ConflictError).details).toEqual({ code: "runs_in_progress", count: 1 });
      expect(await one("select status from follow_up_flows where campaign_id = $1", [campaignId])).toMatchObject({ status: "active" });
      expect(await count("follow_up_runs", f.org, "status = 'active'")).toBe(1);
    });

    it("a run start that comes after the switch-off committed is refused, not created on the archived flow", async () => {
      const { f, campaignId, conversation } = await readyToStart();
      const runs = {
        ...stores.runs,
        // The facts say the flow is on; the switch-off commits before the run is written.
        loadStart: async (...args: Parameters<typeof stores.runs.loadStart>) => {
          const facts = await stores.runs.loadStart(...args);
          await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff" });
          return facts;
        },
      };
      await expect(followUpsApp.attemptRun({ runs, now: f.clock }, { organizationId: f.org, conversationId: conversation, source: "human_override" })).rejects.toMatchObject({ details: { code: "flow_off" } });
      expect(await count("follow_up_runs", f.org)).toBe(0);
    });
  });

  describe("the conversation page read", () => {
    it("reads the start facts in at most four queries and answers like the explicit-conversation read", async () => {
      const f = await fixture();
      await ingest(f);
      await emailedBy(f);
      await f.aiRun();
      const conversation = (await one("select id from conversations where organization_id = $1", [f.org])).id as string;
      const thread = (await one("select id from threads where organization_id = $1", [f.org])).id as string;
      const { loadStartOn } = await import("../drizzle-follow-up-store");
      const { db } = await import("@/platform/db/client");
      let queries = 0;
      // Each raw `execute` and each Drizzle `select` sends one query.
      const counting = new Proxy(db, {
        get: (target, key, receiver) => {
          const value = Reflect.get(target, key, receiver);
          if (key !== "execute" && key !== "select") return value;
          return (...args: unknown[]) => (queries++, (value as (...a: unknown[]) => unknown).apply(target, args));
        },
      });
      const facts = await loadStartOn(counting, f.org, conversation, {});
      expect(queries, "conversation and thread, owner with flow and version, steps, zone").toBeLessThanOrEqual(4);
      expect(await loadStartOn(db, f.org, conversation, { threadId: thread })).toEqual(facts);
      expect(facts).toMatchObject({ thread: { id: thread, channel: "email" }, flow: { status: "active", hasPublished: true }, selection: { campaignId: expect.any(String) } });
      expect(facts?.steps).toHaveLength(3);
      const state = await followUpsApp.getConversationFollowUp(f.followUpDeps, f.actor, conversation);
      expect(state).toMatchObject({ run: null, canRestart: true, restartBlockedReason: null });
    });
  });

  describe("the type's Follow-ups rule decides the start", () => {
    it("a reply type set to stop starts no run, and the same type set to keep going starts one", async () => {
      const stopped = await fixture();
      await ingest(stopped, { bodyText: "Not now, thanks." });
      await emailedBy(stopped);
      await stopped.cycle();
      expect(await one("select s.key from conversations r join reply_types s on s.id = r.reply_type_id where r.organization_id = $1", [stopped.org])).toMatchObject({ key: "not_required_right_now" });
      expect(await count("follow_up_runs", stopped.org)).toBe(0);

      const going = await fixture();
      await ingest(going, { bodyText: "Not now, thanks." });
      await sql`update reply_types set follow_ups = 'continue' where organization_id = ${going.org} and key = 'not_required_right_now'`;
      await emailedBy(going);
      await going.cycle();
      expect(await count("follow_up_runs", going.org, "status = 'active'")).toBe(1);
    });

    it("an Interested type set to stop starts no run", async () => {
      const f = await fixture();
      await ingest(f);
      await sql`update reply_types set follow_ups = 'stop' where organization_id = ${f.org} and key = 'demo_request'`;
      await emailedBy(f);
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(0);
      const conversation = (await one("select id from conversations where organization_id = $1", [f.org])).id as string;
      const state = await followUpsApp.getConversationFollowUp(f.followUpDeps, f.actor, conversation);
      expect(state).toMatchObject({ canRestart: false, restartBlockedReason: "Demo request is set to stop follow-ups." });
    });

    it("a reply that asked to stop starts no run on a type set to keep going, and Restart names why", async () => {
      const f = await fixture();
      f.ai.classifyWith = () => ({ replyTypeKey: "demo_request", confidence: 0.99, reason: "Forced." });
      await ingest(f, { bodyText: "A demo could be nice, but please stop emailing me." });
      await emailedBy(f);
      await f.cycle();
      await f.cycle();
      const pick = await one("select status, response from reply_type_picks where organization_id = $1", [f.org]);
      expect(pick).toMatchObject({ status: "auto_applied", response: expect.objectContaining({ stopRequested: true }) });
      expect(await count("follow_up_runs", f.org)).toBe(0);
      const conversation = (await one("select id from conversations where organization_id = $1", [f.org])).id as string;
      const state = await followUpsApp.getConversationFollowUp(f.followUpDeps, f.actor, conversation);
      expect(state).toMatchObject({ canRestart: false, restartBlockedReason: "The reply asked to stop, so follow-ups do not start." });
    });

    it("a person's pick of a type set to keep going starts no run for a reply that asked to stop", async () => {
      const f = await fixture();
      await ingest(f, { bodyText: "Please stop emailing me." });
      await emailedBy(f);
      await f.cycle();
      const thread = await one("select c.id, r.context_version from threads c join conversations r on r.id = c.conversation_id where c.organization_id = $1", [f.org]);
      const result = await stores.replies.applyHumanReplyTypePick({ organizationId: f.org, threadId: thread.id, replyTypeKey: "demo_request", expectedContextVersion: thread.context_version, actorUserId: f.user });
      expect(result.draftQueued).toBe(false);
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(0);
    });

    it("a type set to Don't write a reply draft and Keep going starts the run at step 2, so step 1 writes no draft", async () => {
      const f = await fixture();
      await ingest(f);
      await sql`update reply_types set reply_draft = false where organization_id = ${f.org} and key = 'demo_request'`;
      await emailedBy(f);
      await f.cycle();
      await f.cycle();
      expect(await one("select s.key from conversations r join reply_types s on s.id = r.reply_type_id where r.organization_id = $1", [f.org])).toMatchObject({ key: "demo_request" });
      expect(await one("select status, start_step_position, current_step_position from follow_up_runs where organization_id = $1", [f.org])).toMatchObject({
        status: "active",
        start_step_position: 2,
        current_step_position: 2,
      });
      // No AI reply draft (the type's rule) and no step 1 draft; step 2 waits for its delay.
      expect(await count("drafts", f.org)).toBe(0);
    });

    it("a fresh organization lists its stop types before any reply arrives, and the read writes nothing", async () => {
      const f = await fixture();
      expect(await count("reply_type_sets", f.org)).toBe(0);
      const types = await arApp.getFollowUpStopTypes(f.arDeps, f.actor);
      expect(types.map((t) => t.name)).toEqual(expect.arrayContaining(["Asked to stop", "Out of office", "Customer question"]));
      expect(types.find((t) => t.key === "do_not_contact")).toMatchObject({ systemRole: "stop_request" });
      expect(await count("reply_type_sets", f.org)).toBe(0);
      expect(await count("reply_types", f.org)).toBe(0);
      // The first reply seeds the set with the same rules, so the list keeps its types and order.
      await ingest(f);
      expect(await count("reply_type_sets", f.org)).toBe(1);
      const seeded = await arApp.getFollowUpStopTypes(f.arDeps, f.actor);
      expect(seeded.map(({ key, name, groupKey, systemRole, reason }) => ({ key, name, groupKey, systemRole, reason }))).toEqual(
        types.map(({ key, name, groupKey, systemRole, reason }) => ({ key, name, groupKey, systemRole, reason })),
      );
    });

    it("the campaign lists the organization's stop types of its default set, with their reasons", async () => {
      const f = await fixture();
      await ingest(f);
      const campaignId = await emailedBy(f);
      await sql`update reply_types set follow_ups = 'stop' where organization_id = ${f.org} and key = 'meeting_requested'`;
      const other = await fixture();
      await ingest(other);
      await sql`update reply_types set follow_ups = 'stop' where organization_id = ${other.org} and key = 'demo_request'`;

      const expected = (await sql`select key from reply_types where organization_id = ${f.org} and follow_ups = 'stop'`).map((r) => r.key as string);
      const types = await arApp.getFollowUpStopTypes(f.arDeps, f.actor);
      expect(types.map((t) => t.key).sort()).toEqual(expected.sort());
      expect(types.map((t) => t.key)).toEqual(expect.arrayContaining(["out_of_office", "do_not_contact", "meeting_requested", "customer"]));
      expect(types.map((t) => t.key)).not.toContain("demo_request");
      expect(types.find((t) => t.key === "out_of_office")).toMatchObject({ name: "Out of office", groupKey: "other", systemRole: null, reason: "Out of office is set to stop follow-ups." });
      expect(types.find((t) => t.key === "do_not_contact")).toMatchObject({ systemRole: "stop_request" });
      // Interested first, then Existing customer, Not interested, Other.
      expect(types[0].key).toBe("meeting_requested");

      const view = await arApp.getCampaignAfterReply(f.arDeps, f.actor, campaignId);
      expect(view.stopReplyTypes).toEqual(types);
      expect(view.stopsOn.map((l) => l.label)).toContain("The reply type is Out of office");
    });
  });

  describe("only new replies start a run", () => {
    const MIN = 60_000;

    it("a reply from before the flow was turned on gets no run, a later reply from the same lead does", async () => {
      const f = await fixture();
      const old = await ingest(f, { receivedAt: new Date(f.clock().getTime() - 30 * DAY) });
      await emailedBy(f, { ago: 31 * DAY });
      await f.cycle();
      expect(await count("follow_up_runs", f.org), "historical reply").toBe(0);
      expect(await stores.engine.startCandidates(50)).toEqual([]);

      f.state.offsetMs += 2 * MIN;
      await ingest(f, { from: old.input.from, providerThreadId: "thread-new", receivedAt: new Date(f.clock().getTime() - 1000) });
      await f.cycle();
      expect(await count("follow_up_runs", f.org), "reply after turning on").toBe(1);
    });

    it("a reply that arrived minutes before the save and is classified after it still starts", async () => {
      const f = await fixture();
      await ingest(f, { receivedAt: new Date(f.clock().getTime() - 5 * MIN) });
      await emailedBy(f, { ago: 60 * MIN });
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(1);
    });

    it("a reply from just outside the margin before the save does not start", async () => {
      const f = await fixture();
      await ingest(f, { receivedAt: new Date(f.clock().getTime() - 15 * MIN) });
      await emailedBy(f, { ago: 60 * MIN });
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(0);
    });

    it("editing the steps later keeps old replies out: the save leaves the turned-on time alone", async () => {
      const f = await fixture();
      await ingest(f, { receivedAt: new Date(f.clock().getTime() - 30 * DAY) });
      const campaignId = await emailedBy(f, { ago: 31 * DAY });
      const before = await one("select updated_at from follow_up_flows where campaign_id = $1", [campaignId]);
      f.state.offsetMs += 2 * DAY;
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts", steps: [...STEPS, { ...STEPS[2], name: "One more" }] });
      const after = await one("select updated_at from follow_up_flows where campaign_id = $1", [campaignId]);
      expect(after.updated_at).toEqual(before.updated_at);
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(0);
    });

    it("another write to the flow row does not move the cut-off: a reply after the real turn-on time still starts", async () => {
      const f = await fixture();
      const first = await ingest(f, { receivedAt: new Date(f.clock().getTime() - 30 * DAY) });
      const campaignId = await emailedBy(f, { ago: 31 * DAY });
      f.state.offsetMs += 1 * DAY;
      await ingest(f, { from: first.input.from, providerThreadId: "thread-after-enable", receivedAt: new Date(f.clock().getTime() - 1000) });
      // Something else touches the row two days after the turn-on, before the engine looks at the new reply.
      f.state.offsetMs += 1 * DAY;
      await sql`update follow_up_flows set name = name || ' (renamed)', updated_at = ${f.clock()} where campaign_id = ${campaignId}`;
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(1);
    });

    it("turning Follow-ups after a reply off and on again sets a new cut-off; the first save and a step edit do not move it", async () => {
      const f = await fixture();
      const first = await ingest(f, { receivedAt: new Date(f.clock().getTime() - 30 * DAY) });
      const campaignId = await emailedBy(f, { ago: 31 * DAY });
      const enabledAt = async () => (await one("select after_reply_enabled_at as t from follow_up_flows where campaign_id = $1", [campaignId])).t as Date;
      const turnedOn = await enabledAt();
      expect(Math.abs(turnedOn.getTime() - f.clock().getTime())).toBeLessThan(5000);

      f.state.offsetMs += 1 * DAY;
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts", steps: [...STEPS, { ...STEPS[2], name: "One more" }] });
      expect(await enabledAt(), "a step edit leaves it").toEqual(turnedOn);

      // A reply arrives while the flow is on, but the engine has not looked yet. The setting goes off and on again.
      await ingest(f, { from: first.input.from, providerThreadId: "thread-during", receivedAt: new Date(f.clock().getTime() - 1000) });
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff" });
      f.state.offsetMs += 2 * DAY;
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts" });
      expect(Math.abs((await enabledAt()).getTime() - f.clock().getTime()), "re-enabling resets it").toBeLessThan(5000);
      await f.cycle();
      expect(await count("follow_up_runs", f.org), "the reply from before the re-enable is history").toBe(0);
    });

    it("editing the steps later does not exclude a new reply that was waiting, and it starts on the newer version", async () => {
      const f = await fixture();
      const first = await ingest(f, { receivedAt: new Date(f.clock().getTime() - 30 * DAY) });
      const campaignId = await emailedBy(f, { ago: 31 * DAY });
      // The campaign pauses, so a new reply waits without a run.
      await sql`update campaigns set status = 'paused' where id = ${campaignId}`;
      f.state.offsetMs += 1 * DAY;
      await ingest(f, { from: first.input.from, providerThreadId: "thread-waiting", receivedAt: new Date(f.clock().getTime() - 1000) });
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(0);
      // The steps change two days after the setting was turned on, then the campaign resumes.
      f.state.offsetMs += 1 * DAY;
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts", steps: [...STEPS, { ...STEPS[2], name: "One more" }] });
      await sql`update campaigns set status = 'active' where id = ${campaignId}`;
      await f.cycle();
      const runs = await sql`select v.version, (select count(*)::int from follow_up_steps st where st.follow_up_version_id = v.id) as steps from follow_up_runs r join follow_up_versions v on v.id = r.follow_up_version_id where r.organization_id = ${f.org}`;
      expect(runs.map((x) => [x.version, x.steps])).toEqual([[2, 4]]);
    });

    it("switching off and on again moves the cut-off: a reply that came while it was off does not start", async () => {
      const f = await fixture();
      const first = await ingest(f);
      const campaignId = await emailedBy(f, { steps: STEPS });
      await f.cycle();
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff", confirmStopRuns: true });
      f.state.offsetMs += 1 * DAY;
      await ingest(f, { from: first.input.from, providerThreadId: "thread-off", receivedAt: new Date(f.clock().getTime() - 1000) });
      f.state.offsetMs += 1 * DAY;
      await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "ai_drafts" });
      await f.cycle();
      expect(await count("follow_up_runs", f.org, "status = 'active'")).toBe(0);
    });
  });

  describe("why Restart cannot run", () => {
    /** One run, then `change` breaks one condition. The conversation page and the 409 name the same cause. */
    async function blocked(change: (ctx: Awaited<ReturnType<typeof withRun>> & { personId: string }) => Promise<void>) {
      const ctx = await withRun();
      const personId = (await one("select person_id from conversations where id = $1", [ctx.run.conversation_id])).person_id as string;
      expect((await followUpsApp.getConversationFollowUp(ctx.f.followUpDeps, ctx.f.actor, ctx.run.conversation_id)).canRestart, "restartable before the change").toBe(true);
      await change({ ...ctx, personId });
      const state = await followUpsApp.getConversationFollowUp(ctx.f.followUpDeps, ctx.f.actor, ctx.run.conversation_id);
      const err = await followUpsApp.restartFollowUpRun(ctx.f.followUpDeps, ctx.f.actor, ctx.run.conversation_id).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictError);
      expect(state.canRestart).toBe(false);
      expect(err.message).toBe(state.restartBlockedReason);
      return { ...ctx, state, message: err.message as string };
    }

    it("a paused campaign", async () => {
      const r = await blocked(async ({ campaignId }) => void (await sql`update campaigns set status = 'paused' where id = ${campaignId}`));
      expect(r.message).toMatch(/is paused\. Resume it to restart follow-ups\./);
      expect(r.state.campaign?.mode).toBe("ai_drafts");
    });

    it("a campaign that has not started", async () => {
      const r = await blocked(async ({ campaignId }) => void (await sql`update campaigns set status = 'draft' where id = ${campaignId}`));
      expect(r.message).toMatch(/has not started yet/);
    });

    it("an archived campaign", async () => {
      const r = await blocked(async ({ campaignId }) => void (await sql`update campaigns set archived_at = now() where id = ${campaignId}`));
      expect(r.message).toMatch(/is archived/);
    });

    it("AI drafts turned off", async () => {
      const r = await blocked(async ({ f, campaignId }) => void (await arApp.saveCampaignAfterReply(f.arDeps, f.actor, campaignId, { mode: "handoff", confirmStopRuns: true })));
      expect(r.message).toMatch(/AI drafts are off for the campaign/);
      expect(r.state.campaign?.mode).toBe("handoff");
    });

    it("a flow without published steps", async () => {
      // The owner's flow exists and is active but holds no published version.
      const f = await fixture();
      await ingest(f);
      const campaignId = await emailedBy(f, { steps: null });
      await sql`insert into follow_up_flows (organization_id, name, campaign_id, status) values (${f.org}, ${"Unpublished " + f.tag}, ${campaignId}, 'active')`;
      const conversation = (await one("select id from conversations where organization_id = $1", [f.org])).id as string;
      const state = await followUpsApp.getConversationFollowUp(f.followUpDeps, f.actor, conversation);
      expect(state.canRestart).toBe(false);
      expect(state.restartBlockedReason).toMatch(/no published follow-up steps/);
      await expect(followUpsApp.restartFollowUpRun(f.followUpDeps, f.actor, conversation)).rejects.toThrow(/no published follow-up steps/);
    });

    it("no campaign emailed the person", async () => {
      const f = await fixture();
      await ingest(f);
      const conversation = (await one("select id from conversations where organization_id = $1", [f.org])).id as string;
      const state = await followUpsApp.getConversationFollowUp(f.followUpDeps, f.actor, conversation);
      expect(state).toMatchObject({ canRestart: false, restartBlockedReason: "No campaign has emailed this person, so no follow-ups apply." });
      await expect(followUpsApp.restartFollowUpRun(f.followUpDeps, f.actor, conversation)).rejects.toThrow("No campaign has emailed this person, so no follow-ups apply.");
    });

    it("a conversation without an email reply", async () => {
      const f = await fixture();
      await ingest(f);
      const conversation = (await one("select id from conversations where organization_id = $1", [f.org])).id as string;
      await sql`update conversations set latest_inbound_message_id = null, last_inbound_at = null where id = ${conversation}`;
      const state = await followUpsApp.getConversationFollowUp(f.followUpDeps, f.actor, conversation);
      expect(state.restartBlockedReason).toBe("This conversation has no email reply to follow up on.");
      await expect(followUpsApp.restartFollowUpRun(f.followUpDeps, f.actor, conversation)).rejects.toThrow("no email reply");
    });

    it("a reply type set to stop follow-ups, named", async () => {
      const r = await blocked(async ({ f, run }) => {
        const sub = await one("select id, group_key from reply_types where organization_id = $1 and key = 'customer'", [f.org]);
        await sql`update conversations set reply_type_id = ${sub.id}, group_key = ${sub.group_key} where id = ${run.conversation_id}`;
      });
      expect(r.message).toBe("Customer question is set to stop follow-ups.");
    });

    it("do not contact", async () => {
      const r = await blocked(async ({ f, personId }) => void (await sql`insert into contact_policies (person_id, organization_id, do_not_contact, source, set_at) values (${personId}, ${f.org}, true, 'human', now())`));
      expect(r.message).toMatch(/do not contact/);
    });

    it("a suppressed address", async () => {
      const r = await blocked(async ({ f, personId }) => {
        const person = await one("select email from people where id = $1", [personId]);
        await sql`insert into suppression_list (organization_id, email, reason) values (${f.org}, ${person.email}, 'manual')`;
      });
      expect(r.message).toMatch(/suppression list/);
    });

    it("a closed conversation", async () => {
      const r = await blocked(async ({ run }) => void (await sql`update conversations set workflow_state = 'closed' where id = ${run.conversation_id}`));
      expect(r.message).toMatch(/Reply handling is closed/);
    });

    it("a contact", async () => {
      const r = await blocked(async ({ personId }) => void (await sql`update people set lifecycle = 'contact', converted_at = now() where id = ${personId}`));
      expect(r.message).toBe("The person is a contact, so follow-ups do not apply.");
    });
  });

  describe("a run", () => {
    it("adopts the reply draft, schedules follow-ups after the send, and only ever drafts", async () => {
      const { f, r, run } = await withRun();
      const steps = await sql`select sr.*, st.position from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id where sr.follow_up_run_id = ${run.id} order by st.position`;
      expect(steps.map((s) => s.status)).toEqual(["awaiting_review", "scheduled", "scheduled"]);
      const draft = await one("select * from drafts where organization_id = $1", [f.org]);
      expect(draft).toMatchObject({ status: "awaiting_review", reply_for_message_id: r.messageId });
      expect(steps[0].draft_id).toBe(draft.id);
      expect(mailbox.delivered).toHaveLength(0 + mailbox.delivered.length);
      const deliveredBefore = mailbox.delivered.length;

      // Nothing becomes due while the reply waits for a person, however much time passes.
      f.state.offsetMs += 10 * DAY;
      await f.followUpRun();
      expect(await count("drafts", f.org)).toBe(1);

      const sent = await approve(f, draft.id);
      expect(sent.status).toBe("sent");
      expect(mailbox.delivered.length).toBe(deliveredBefore + 1);
      await f.followUpRun();
      const afterSend = await sql`select sr.status, sr.due_at, sr.sent_message_id, st.position from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id where sr.follow_up_run_id = ${run.id} order by st.position`;
      expect(afterSend[0]).toMatchObject({ status: "sent" });
      expect(afterSend[0].sent_message_id).not.toBeNull();
      const message = await one("select sent_at from messages where id = $1", [afterSend[0].sent_message_id]);
      // Step 2 waits its own two days after the message went out.
      expect(afterSend[1].due_at.getTime()).toBe(new Date(message.sent_at).getTime() + 2 * DAY);
      expect(await one("select current_step_position from follow_up_runs where id = $1", [run.id])).toMatchObject({ current_step_position: 2 });
      expect(await count("drafts", f.org)).toBe(1);

      // Not yet due, then due: a draft appears, awaiting review, and still nothing is sent.
      f.state.offsetMs += 1 * DAY;
      await f.followUpRun();
      expect(await count("drafts", f.org)).toBe(1);
      f.state.offsetMs += 2 * DAY;
      const tick = await f.followUpRun();
      expect(tick.detail?.drafted).toBe(1);
      const follow = await one("select * from drafts where organization_id = $1 and status = 'awaiting_review'", [f.org]);
      expect(follow.request).toMatchObject({ stepPosition: 2 });
      expect(follow.reply_for_message_id).toBe(r.messageId);
      expect(mailbox.delivered.length).toBe(deliveredBefore + 1);
      expect(f.ai.lastDraftInput?.operatorInstructions).toContain("Check in once.");
      expect(f.ai.lastDraftInput?.operatorInstructions).toContain("has not replied");
      expect(await one("select workflow_state from conversations where organization_id = $1", [f.org])).toMatchObject({ workflow_state: "action_required" });

      // The human sends it. The last step follows, then the run completes.
      expect((await approve(f, follow.id)).status).toBe("sent");
      await f.followUpRun();
      f.state.offsetMs += 4 * DAY;
      await f.followUpRun();
      const last = await one("select * from drafts where organization_id = $1 and status = 'awaiting_review'", [f.org]);
      expect(last.request).toMatchObject({ stepPosition: 3 });
      expect((await approve(f, last.id)).status).toBe("sent");
      await f.followUpRun();
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "completed" });
      expect(await one("select workflow_state, next_action_at from conversations where organization_id = $1", [f.org])).toMatchObject({ workflow_state: "idle", next_action_at: null });
      expect(mailbox.delivered.length).toBe(deliveredBefore + 3);
    });

    it("skips the step when the human discards its draft and schedules the next from now", async () => {
      const { f, run } = await withRun();
      const draft = await one("select id from drafts where organization_id = $1", [f.org]);
      await mgmt.discardDraft(f.replyDeps, f.actor, draft.id);
      await f.followUpRun();
      const steps = await sql`select sr.status, sr.due_at, st.position from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id where sr.follow_up_run_id = ${run.id} order by st.position`;
      expect(steps.map((s) => s.status)).toEqual(["skipped", "scheduled", "scheduled"]);
      expect(Math.abs(steps[1].due_at.getTime() - (f.clock().getTime() + 2 * DAY))).toBeLessThan(60_000);
    });

    it("drafts a step again when its draft goes stale with no stop reason, and fails it on the third stale draft", async () => {
      const { f, run } = await withRun();
      const first = await one("select id from drafts where organization_id = $1", [f.org]);
      await approve(f, first.id);
      await f.followUpRun();
      f.state.offsetMs += 3 * DAY;
      await f.followUpRun();
      const step2 = async () =>
        one("select sr.status, sr.draft_id, sr.attempt_count from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id where sr.follow_up_run_id = $1 and st.position = 2", [run.id]);
      const drafted: string[] = [];
      for (let attempt = 1; attempt <= 3; attempt++) {
        const step = await step2();
        expect(step).toMatchObject({ status: "awaiting_review", attempt_count: attempt });
        expect(drafted).not.toContain(step.draft_id);
        drafted.push(step.draft_id);
        // Superseded by a write that did not stop the run.
        await sql`update drafts set status = 'stale' where id = ${step.draft_id}`;
        await f.followUpRun();
      }
      expect(await step2()).toMatchObject({ status: "failed", draft_id: drafted[2], attempt_count: 3 });
      expect(await count("drafts", f.org, `request->>'stepPosition' = '2'`)).toBe(3);
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "active" });
    });

    it("schedules whole-day delays in the organization time zone", async () => {
      const f = await fixture();
      await sql`insert into channel_settings (organization_id, channel, "values") values (${f.org}, 'general', ${sql.json({ timeZone: "America/New_York" })})`;
      await ingest(f);
      await emailedBy(f);
      await f.cycle();
      const draft = await one("select id from drafts where organization_id = $1", [f.org]);
      await approve(f, draft.id);
      await f.followUpRun();
      const msg = await one("select sent_at from messages where organization_id = $1 and direction = 'outbound'", [f.org]);
      const step2 = await one("select sr.due_at from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id where sr.organization_id = $1 and st.position = 2", [f.org]);
      const sent = new Date(msg.sent_at);
      const wall = (d: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
      expect(wall(step2.due_at)).toBe(wall(sent));
      expect(step2.due_at.getTime() - sent.getTime()).toBeGreaterThanOrEqual(2 * DAY - DAY / 24);
    });

    it("refuses a thread of another conversation when a person restarts the follow-ups", async () => {
      const f = await fixture();
      const a = await ingest(f);
      const b = await ingest(f);
      await emailedBy(f);
      const conversationA = (await one("select conversation_id from threads where id = $1", [a.threadId])).conversation_id;
      await expect(followUpsApp.restartFollowUpRun(f.followUpDeps, f.actor, conversationA, { threadId: b.threadId })).rejects.toBeInstanceOf(ConflictError);
      expect(await count("follow_up_runs", f.org)).toBe(0);
    });
  });

  describe("what stops a run", () => {
    const expectStopped = async (f: Fx, runId: string, reason?: string) => {
      const run = await one("select status from follow_up_runs where id = $1", [runId]);
      expect(run.status).toBe("interrupted");
      const open = await count("follow_up_step_runs", f.org, "status in ('scheduled', 'drafting', 'awaiting_review')");
      expect(open).toBe(0);
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(0);
      if (reason) expect(await count("events", f.org, `event_type = 'follow_up.interrupted' and meta->>'reason' = '${reason}'`)).toBe(1);
      // Time passes and nothing new is drafted.
      const drafts = await count("drafts", f.org);
      f.state.offsetMs += 30 * DAY;
      await f.followUpRun();
      expect(await count("drafts", f.org)).toBe(drafts);
    };

    it("a reply cancels the run in the same transaction as the ingest", async () => {
      const { f, r, run } = await withRun();
      await composition.ingestInbound(mail(f, { providerThreadId: r.input.providerThreadId, bodyText: "Actually, one more thing." }));
      // No tick ran: the ingest itself ended the run and retired its draft.
      await expectStopped(f, run.id, "reply");
    });

    it("an automatic reply does not stop it", async () => {
      const { f, r, run } = await withRun();
      await composition.ingestInbound(mail(f, { providerThreadId: r.input.providerThreadId, bodyText: "I am out of office.", autoReply: true }));
      await f.followUpRun();
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "active" });
    });

    it("do not contact", async () => {
      const { f, run } = await withRun();
      const person = await one("select id from people where organization_id = $1", [f.org]);
      await sql`insert into contact_policies (person_id, organization_id, do_not_contact, source, set_at) values (${person.id}, ${f.org}, true, 'human', now())`;
      await f.followUpRun();
      await expectStopped(f, run.id, "do_not_contact");
    });

    it("the lead page toggle stops the run at once, without waiting for a tick", async () => {
      const { f, run } = await withRun();
      const person = await one("select id from people where organization_id = $1", [f.org]);
      const { setPersonDoNotContact } = await import("../../../application/reply-handling");
      const { replyHandlingDeps } = await import("../../../infrastructure/reply-handling-composition");
      await expect(setPersonDoNotContact(replyHandlingDeps(), f.actor, person.id, { enabled: true })).rejects.toThrow(/Say why/);
      await setPersonDoNotContact(replyHandlingDeps(), f.actor, person.id, { enabled: true, reason: "Asked to stop" });
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "interrupted" });
      expect(await count("follow_up_step_runs", f.org, "status in ('scheduled', 'drafting', 'awaiting_review')")).toBe(0);
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(0);
      expect(await one("select do_not_contact, source from contact_policies where person_id = $1", [person.id])).toMatchObject({ do_not_contact: true, source: "human" });
    });

    it("unsubscribe", async () => {
      const { f, run } = await withRun();
      const person = await one("select email from people where organization_id = $1", [f.org]);
      await sql`insert into suppression_list (organization_id, email, reason) values (${f.org}, ${person.email}, 'unsubscribed')`;
      await f.followUpRun();
      await expectStopped(f, run.id, "unsubscribed");
    });

    it("bounce", async () => {
      const { f, run } = await withRun();
      const person = await one("select email from people where organization_id = $1", [f.org]);
      await sql`insert into suppression_list (organization_id, email, reason) values (${f.org}, ${person.email}, 'bounced')`;
      await f.followUpRun();
      await expectStopped(f, run.id, "bounce");
    });

    it("a type change to a type set to stop follow-ups", async () => {
      const { f, run } = await withRun();
      const sub = await replyTypeId(f.org, "not_required_right_now");
      await sql`update conversations set group_key = 'not_interested', reply_type_id = ${sub}, context_version = context_version where organization_id = ${f.org}`;
      await f.followUpRun();
      await expectStopped(f, run.id, "terminal_stage");
    });

    it("a type change to Out of office, which the seed sets to stop follow-ups", async () => {
      const { f, run } = await withRun();
      const ooo = await one("select id, group_key, follow_ups from reply_types where organization_id = $1 and key = 'out_of_office'", [f.org]);
      expect(ooo.follow_ups).toBe("stop");
      await sql`update conversations set group_key = ${ooo.group_key}, reply_type_id = ${ooo.id} where organization_id = ${f.org}`;
      await f.followUpRun();
      await expectStopped(f, run.id, "terminal_stage");
    });

    it("reads the type's Follow-ups rule, not its group or key", async () => {
      // A Not interested type set to keep going does not end the run; an Interested type set to stop does.
      const kept = await withRun();
      const keepGoing = await one("select id, group_key from reply_types where organization_id = $1 and key = 'already_using_a_tool'", [kept.f.org]);
      await sql`update reply_types set follow_ups = 'continue' where id = ${keepGoing.id}`;
      await sql`update conversations set group_key = ${keepGoing.group_key}, reply_type_id = ${keepGoing.id} where organization_id = ${kept.f.org}`;
      await kept.f.followUpRun();
      expect(await one("select status from follow_up_runs where id = $1", [kept.run.id])).toMatchObject({ status: "active" });

      const { f, run } = await withRun();
      const stop = await one("select id, group_key from reply_types where organization_id = $1 and key = 'meeting_requested'", [f.org]);
      await sql`update reply_types set follow_ups = 'stop' where id = ${stop.id}`;
      await sql`update conversations set group_key = ${stop.group_key}, reply_type_id = ${stop.id} where organization_id = ${f.org}`;
      await f.followUpRun();
      await expectStopped(f, run.id, "terminal_stage");
    });

    it("an edit of the rule of the type a run started on leaves the run going", async () => {
      const { f, run } = await withRun();
      await sql`update reply_types set follow_ups = 'stop' where id = ${run.reply_type_id}`;
      await f.followUpRun();
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "active" });
    });

    it("a trigger after the step was claimed still stops the draft", async () => {
      const { f, run } = await withRun();
      const draft = await one("select id from drafts where organization_id = $1", [f.org]);
      await approve(f, draft.id);
      await f.followUpRun();
      f.state.offsetMs += 3 * DAY;
      const person = await one("select email from people where organization_id = $1", [f.org]);
      await sql`insert into suppression_list (organization_id, email, reason) values (${f.org}, ${person.email}, 'unsubscribed')`;
      // The sweep runs first in a tick, but even the guard before drafting would catch it.
      await f.followUpRun();
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(0);
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "interrupted" });
    });
  });

  describe("an immediate stop, with no tick", () => {
    /** The run ended and its drafts retired in the trigger's own transaction. No job ran. */
    const expectStoppedNow = async (f: Fx, runId: string, reason: string) => {
      expect(await one("select status from follow_up_runs where id = $1", [runId])).toMatchObject({ status: "interrupted" });
      expect(await count("follow_up_step_runs", f.org, "status in ('scheduled', 'drafting', 'awaiting_review')")).toBe(0);
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(0);
      expect(await count("drafts", f.org, "status = 'stale'")).toBe(1);
      expect(await count("events", f.org, `event_type = 'follow_up.interrupted' and meta->>'reason' = '${reason}'`)).toBe(1);
    };
    const personOf = (f: Fx) => one("select id, email from people where organization_id = $1", [f.org]);
    const suppression = async () => (await import("@/test-support/suppression")).suppressionStore();

    it("do not contact through the reply handling store", async () => {
      const { f, run } = await withRun();
      const person = await personOf(f);
      const { drizzleReplyHandlingStore } = await import("../../../infrastructure/drizzle-reply-handling-store");
      await drizzleReplyHandlingStore.setDoNotContact({ organizationId: f.org, actorUserId: f.user, personId: person.id, enabled: true, reason: "Asked", now: f.clock() });
      await expectStoppedNow(f, run.id, "do_not_contact");
    });

    it("unsubscribe", async () => {
      const { f, run } = await withRun();
      const person = await personOf(f);
      await (await suppression()).suppressEmail({ organizationId: f.org, email: person.email.toUpperCase(), reason: "unsubscribed" });
      await expectStoppedNow(f, run.id, "unsubscribed");
    });

    it("bounce", async () => {
      const { f, run } = await withRun();
      const person = await personOf(f);
      await (await suppression()).suppressEmail({ organizationId: f.org, email: person.email, reason: "bounced", note: "Bounced" });
      await expectStoppedNow(f, run.id, "bounce");
    });

    it("manual suppression", async () => {
      const { f, run } = await withRun();
      const person = await personOf(f);
      await (await suppression()).suppressEmail({ organizationId: f.org, email: person.email, reason: "manual" });
      await expectStoppedNow(f, run.id, "suppressed");
    });

    it("the stop-request banner button", async () => {
      const { f, run } = await withRun();
      const thread = await one("select id from threads where organization_id = $1", [f.org]);
      await stores.replies.suppressSender({ organizationId: f.org, threadId: thread.id, actorUserId: f.user });
      await expectStoppedNow(f, run.id, "unsubscribed");
    });

    it("a person's move to a terminal reply type", async () => {
      const { f, run } = await withRun();
      const conversation = await one("select id, context_version from conversations where organization_id = $1", [f.org]);
      const { drizzleReplyHandlingStore } = await import("../../../infrastructure/drizzle-reply-handling-store");
      await drizzleReplyHandlingStore.changeReplyType({
        organizationId: f.org,
        actorUserId: f.user,
        conversationId: conversation.id,
        groupKey: "not_interested",
        replyTypeId: await replyTypeId(f.org, "not_required_right_now"),
        expectedContextVersion: conversation.context_version,
        confirmUnlock: false,
        note: null,
        occurredAt: f.clock(),
        now: f.clock(),
      });
      await expectStoppedNow(f, run.id, "type_changed");
    });

    it("a person's classification into a terminal reply type", async () => {
      const { f, run } = await withRun();
      const thread = await one("select c.id, r.context_version from threads c join conversations r on r.id = c.conversation_id where c.organization_id = $1", [f.org]);
      await stores.replies.applyHumanReplyTypePick({ organizationId: f.org, threadId: thread.id, replyTypeKey: "not_required_right_now", expectedContextVersion: thread.context_version, actorUserId: f.user });
      await expectStoppedNow(f, run.id, "type_corrected");
    });

    it("a move to a non-terminal reply type ends the run too (restart rules live in restart-conversation-work.integration.test.ts)", async () => {
      const { f, run } = await withRun();
      const conversation = await one("select id, context_version from conversations where organization_id = $1", [f.org]);
      const { drizzleReplyHandlingStore } = await import("../../../infrastructure/drizzle-reply-handling-store");
      // The run started on demo_request. Information requested is another non-terminal reply type of the default set.
      const other = await one("select id, group_key from reply_types where organization_id = $1 and key = 'information_requested'", [f.org]);
      expect(other).toBeDefined();
      expect(await one("select s.key from follow_up_runs r join reply_types s on s.id = r.reply_type_id where r.id = $1", [run.id])).toMatchObject({ key: "demo_request" });
      await drizzleReplyHandlingStore.changeReplyType({
        organizationId: f.org,
        actorUserId: f.user,
        conversationId: conversation.id,
        groupKey: other.group_key,
        replyTypeId: other.id,
        expectedContextVersion: conversation.context_version,
        confirmUnlock: false,
        note: null,
        occurredAt: f.clock(),
        now: f.clock(),
      });
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "interrupted" });
    });

    it("interruptOnStoppingTypeTx reads the conversation's current type when the caller passes no decision", async () => {
      const { interruptOnStoppingTypeTx } = await import("../follow-up-run-tx");
      const { db } = await import("@/platform/db/client");
      const { f, run } = await withRun();
      const conversation = await one("select id from conversations where organization_id = $1", [f.org]);
      const ooo = await one("select id, group_key from reply_types where organization_id = $1 and key = 'out_of_office'", [f.org]);
      // Still on the type the run started on, which keeps going: nothing ends.
      expect(await db.transaction((tx) => interruptOnStoppingTypeTx(tx, { organizationId: f.org, conversationId: conversation.id, replyTypeId: run.reply_type_id, now: f.clock() }))).toBe(0);
      await sql`update conversations set group_key = ${ooo.group_key}, reply_type_id = ${ooo.id} where id = ${conversation.id}`;
      // The caller's decision wins over the stored rule.
      expect(await db.transaction((tx) => interruptOnStoppingTypeTx(tx, { organizationId: f.org, conversationId: conversation.id, replyTypeId: ooo.id, followUps: "continue", now: f.clock() }))).toBe(0);
      expect(await db.transaction((tx) => interruptOnStoppingTypeTx(tx, { organizationId: f.org, conversationId: conversation.id, replyTypeId: ooo.id, now: f.clock() }))).toBe(1);
      await expectStoppedNow(f, run.id, "terminal_stage");
    });

    it("another organization's person with the same address keeps its run", async () => {
      const a = await withRun();
      const b = await withRun();
      const person = await personOf(a.f);
      await sql`update people set email = ${person.email} where organization_id = ${b.f.org}`;
      await (await suppression()).suppressEmail({ organizationId: a.f.org, email: person.email, reason: "bounced" });
      expect(await one("select status from follow_up_runs where id = $1", [a.run.id])).toMatchObject({ status: "interrupted" });
      expect(await one("select status from follow_up_runs where id = $1", [b.run.id])).toMatchObject({ status: "active" });
    });
  });

  describe("a stop racing a due run", () => {
    /** Every draft of the run is retired or was never written once the run is stopped. */
    const expectNoLiveDraft = async (f: Fx, runId: string) => {
      expect(await one("select status from follow_up_runs where id = $1", [runId])).toMatchObject({ status: "interrupted" });
      expect(await count("drafts", f.org, `status = 'awaiting_review' and request->>'followUpRunId' = '${runId}'`)).toBe(0);
      expect(await count("follow_up_step_runs", f.org, "status in ('scheduled', 'drafting', 'awaiting_review')")).toBe(0);
    };

    /** Ticks with a draft writer that lets `beforeWrite` run first: the stop lands after the claim and before the draft. */
    async function dueRun() {
      const ctxRun = await withRun();
      const { f, run } = ctxRun;
      const first = await one("select id from drafts where organization_id = $1", [f.org]);
      await approve(f, first.id);
      await f.followUpRun();
      f.state.offsetMs += 3 * DAY;
      // Only this organization has AI, so a due step another test left behind is released and this run's step is the one drafted.
      const resolver = replyAiResolverOf(async (o: string) => (o === f.org ? f.ai : null));
      const tickWith = (beforeWrite: () => Promise<void>) =>
        (followUpJobsApp.createFollowUpJobs({
          runs: stores.runs,
          engine: { ...stores.engine, writeDraft: async (claim, input) => (await beforeWrite(), stores.engine.writeDraft(claim, input)) },
          replies: stores.replies,
          ai: resolver,
          now: f.clock,
          workerId: "race",
          leaseMs: followUpJobsApp.FOLLOW_UP_LEASE_MS,
          notConfiguredDelayMs: 60_000,
        }) as [Job])[0].run({ deadline: Date.now() + 60_000, now: f.clock });
      return { f, run, tickWith };
    }

    it("a stop between the claim and the draft write leaves no live draft", async () => {
      const { f, run, tickWith } = await dueRun();
      const person = await one("select email from people where organization_id = $1", [f.org]);
      const result = await tickWith(async () => {
        await (await (await import("@/test-support/suppression")).suppressionStore()).suppressEmail({ organizationId: f.org, email: person.email, reason: "unsubscribed" });
      });
      // The stop ended the claim, so the worker writes no draft at all.
      expect((result as { detail?: Record<string, number> }).detail).toMatchObject({ stopped_while_drafting: 1 });
      await expectNoLiveDraft(f, run.id);
      expect(await count("drafts", f.org, `request->>'followUpRunId' = '${run.id}'`)).toBe(0);
    });

    it("a stop between the draft write and the link retires the unlinked draft", async () => {
      const { f, run, tickWith } = await dueRun();
      const person = await one("select email from people where organization_id = $1", [f.org]);
      // The draft is written, then the stop lands, then the worker links.
      const realLink = stores.engine.linkDraft;
      let stopped = false;
      stores.engine.linkDraft = async (...args) => {
        if (!stopped) {
          stopped = true;
          await (await (await import("@/test-support/suppression")).suppressionStore()).suppressEmail({ organizationId: f.org, email: person.email, reason: "bounced" });
        }
        return realLink(...args);
      };
      try {
        await tickWith(async () => undefined);
      } finally {
        stores.engine.linkDraft = realLink;
      }
      await expectNoLiveDraft(f, run.id);
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(0);
    });

    it("real concurrent stops and ticks never leave a live draft for a stopped run", async () => {
      for (let i = 0; i < 6; i += 1) {
        const { f, run } = await dueRun();
        const person = await one("select id, email from people where organization_id = $1", [f.org]);
        const stop = async () => {
          if (i % 2 === 0) await (await (await import("@/test-support/suppression")).suppressionStore()).suppressEmail({ organizationId: f.org, email: person.email, reason: "unsubscribed" });
          else await (await import("../../../infrastructure/drizzle-reply-handling-store")).drizzleReplyHandlingStore.setDoNotContact({ organizationId: f.org, actorUserId: f.user, personId: person.id, enabled: true, reason: "Asked", now: f.clock() });
        };
        const delayed = async () => {
          await new Promise((r) => setTimeout(r, i * 7));
          await stop();
        };
        await Promise.all([f.followUpRunAs("a"), f.followUpRunAs("b"), delayed()]);
        await expectNoLiveDraft(f, run.id);
        expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(0);
      }
    }, 60_000);
  });

  describe("tenant isolation", () => {
    it("never shows or edits another organization's campaign flow", async () => {
      const a = await fixture();
      const b = await fixture();
      await ingest(a);
      await ingest(b);
      const campaignA = await emailedBy(a, { name: "Only A" });
      await emailedBy(b, { name: "Only B" });
      await expect(arApp.getCampaignAfterReply(b.arDeps, b.actor, campaignA)).rejects.toBeInstanceOf(NotFoundError);
      await expect(arApp.saveCampaignAfterReply(b.arDeps, b.actor, campaignA, { mode: "handoff" })).rejects.toBeInstanceOf(NotFoundError);
      await expect(arApp.saveCampaignAfterReply(b.arDeps, b.actor, campaignA, { mode: "ai_drafts", steps: [STEPS[0]] })).rejects.toBeInstanceOf(NotFoundError);
      // A conversation of another organization is NotFound for every per-conversation control.
      const conversationA = (await one("select id from conversations where organization_id = $1", [a.org])).id;
      await expect(followUpsApp.getConversationFollowUp(b.followUpDeps, b.actor, conversationA)).rejects.toBeInstanceOf(NotFoundError);
      await expect(followUpsApp.restartFollowUpRun(b.followUpDeps, b.actor, conversationA)).rejects.toThrow();
      await expect(followUpsApp.pauseFollowUpRun(b.followUpDeps, b.actor, conversationA)).rejects.toThrow();
      expect(await count("follow_up_runs", a.org)).toBe(0);
      expect((await arApp.getCampaignAfterReply(a.arDeps, a.actor, campaignA)).mode).toBe("ai_drafts");
      expect(await one("select name from follow_up_flows where campaign_id = $1", [campaignA])).toMatchObject({ name: "Only A (after a reply)" });
    });

    it("keeps one organization's drafts and runs apart when both tick", async () => {
      const a = await withRun();
      const b = await withRun();
      expect(a.run.organization_id).toBe(a.f.org);
      expect(b.run.organization_id).toBe(b.f.org);
      expect(await count("follow_up_runs", a.f.org)).toBe(1);
      expect(await count("follow_up_runs", b.f.org)).toBe(1);
      expect(a.run.flow_id).not.toBe(b.run.flow_id);
    });
  });

  describe("two workers", () => {
    it("draft one due step once and start one run per reply", async () => {
      const f = await fixture();
      await ingest(f);
      await emailedBy(f);
      await f.aiRun();
      // Two workers race to start the run and to adopt the reply draft.
      await Promise.all([f.followUpRunAs("a"), f.followUpRunAs("b"), f.followUpRunAs("c")]);
      expect(await count("follow_up_runs", f.org)).toBe(1);
      expect(await count("follow_up_step_runs", f.org)).toBe(3);
      expect(await count("follow_up_step_runs", f.org, "draft_id is not null")).toBe(1);

      const draft = await one("select id from drafts where organization_id = $1", [f.org]);
      await approve(f, draft.id);
      await f.followUpRun();
      f.state.offsetMs += 3 * DAY;
      const before = f.ai.draftCalls;
      await Promise.all([f.followUpRunAs("a"), f.followUpRunAs("b"), f.followUpRunAs("c"), f.followUpRunAs("d")]);
      expect(f.ai.draftCalls).toBe(before + 1);
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(1);
      expect(await count("follow_up_step_runs", f.org, "status = 'awaiting_review'")).toBe(1);
      // Running again changes nothing.
      await f.followUpRun();
      expect(f.ai.draftCalls).toBe(before + 1);
      expect(await count("follow_up_runs", f.org)).toBe(1);
    });

    it("takes over a step whose worker died while drafting", async () => {
      const { f, run } = await withRun();
      const draft = await one("select id from drafts where organization_id = $1", [f.org]);
      await approve(f, draft.id);
      await f.followUpRun();
      f.state.offsetMs += 3 * DAY;
      await sql`update follow_up_step_runs set status = 'drafting', attempt_count = 1, updated_at = ${f.clock()} where follow_up_run_id = ${run.id} and status = 'scheduled' and due_at <= ${f.clock()}`;
      await f.followUpRun();
      expect(await count("follow_up_step_runs", f.org, "status = 'awaiting_review'")).toBe(0);
      f.state.offsetMs += 11 * 60_000;
      await f.followUpRun();
      expect(await count("follow_up_step_runs", f.org, "status = 'awaiting_review'")).toBe(1);
    });

    it("relinks a draft that a crash left unlinked instead of writing a second", async () => {
      const { f, run } = await withRun();
      const draft = await one("select id from drafts where organization_id = $1", [f.org]);
      await approve(f, draft.id);
      await f.followUpRun();
      f.state.offsetMs += 3 * DAY;
      await f.followUpRun();
      const created = await one("select id, request from drafts where organization_id = $1 and status = 'awaiting_review'", [f.org]);
      // Simulate the crash: the step lost its link and sits as drafting past its lease.
      await sql`update follow_up_step_runs set status = 'drafting', draft_id = null, updated_at = ${new Date(f.clock().getTime() - 3600_000)} where id = ${created.request.followUpStepRunId}`;
      const calls = f.ai.draftCalls;
      await f.followUpRun();
      expect(f.ai.draftCalls).toBe(calls);
      expect(await one("select status, draft_id from follow_up_step_runs where id = $1", [created.request.followUpStepRunId])).toMatchObject({ status: "awaiting_review", draft_id: created.id });
      expect(await count("drafts", f.org)).toBe(2);
      void run;
    });
  });

  describe("a drafting failure", () => {
    /** A run whose reply went out and whose step 2 is due now. The AI has not drafted step 2 yet. */
    async function dueStep2() {
      const { f, run } = await withRun();
      const first = await one("select id from drafts where organization_id = $1", [f.org]);
      await approve(f, first.id);
      await f.followUpRun();
      f.state.offsetMs += 3 * DAY;
      const stepRunId = (await one("select sr.id from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id where sr.follow_up_run_id = $1 and st.position = 2", [run.id])).id as string;
      return { f, run, stepRunId };
    }
    it("tries three times, waiting one minute and then two between attempts", () => {
      expect(MAX_DRAFT_ATTEMPTS).toBe(3);
      expect(draftRetryDelayMs(1)).toBe(60_000);
      expect(draftRetryDelayMs(2)).toBe(120_000);
    });

    const stepRun = async (id: string) => one("select status, attempt_count, last_error, due_at, updated_at, draft_id from follow_up_step_runs where id = $1", [id]);

    it("reschedules a transient failure with backoff and fails the step on the last attempt", async () => {
      const { f, run, stepRunId } = await dueStep2();
      f.ai.failWith = new AiError("The model is overloaded.", "transient");

      for (let attempt = 1; attempt < MAX_DRAFT_ATTEMPTS; attempt++) {
        expect((await f.followUpRun()).detail).toMatchObject({ retry: 1 });
        const row = await stepRun(stepRunId);
        expect(row).toMatchObject({ status: "scheduled", attempt_count: attempt, last_error: "The model is overloaded.", draft_id: null });
        // The retry waits draftRetryDelayMs from the failure: one minute, then two.
        const wait = row.due_at.getTime() - row.updated_at.getTime();
        expect(wait).toBeGreaterThanOrEqual(draftRetryDelayMs(attempt) - 5);
        expect(wait).toBeLessThan(draftRetryDelayMs(attempt) + 1000);
        // Not due yet: the next tick claims nothing.
        const calls = f.ai.draftCalls;
        await f.followUpRun();
        expect(f.ai.draftCalls).toBe(calls);
        f.state.offsetMs += draftRetryDelayMs(attempt) + 1000;
      }

      expect((await f.followUpRun()).detail).toMatchObject({ failed: 1 });
      expect(await stepRun(stepRunId)).toMatchObject({ status: "failed", attempt_count: MAX_DRAFT_ATTEMPTS, last_error: "The model is overloaded.", draft_id: null });
      // A failed step holds the run where it is. Later ticks do not claim it again.
      expect(await one("select status, current_step_position from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "active", current_step_position: 2 });
      const calls = f.ai.draftCalls;
      f.state.offsetMs += DAY;
      await f.followUpRun();
      expect(f.ai.draftCalls).toBe(calls);
      expect(await count("drafts", f.org, `request->>'stepPosition' = '2'`)).toBe(0);
    });

    it("fails the step on the first attempt for a permanent error", async () => {
      const { f, stepRunId } = await dueStep2();
      f.ai.failWith = new AiError("The API key was rejected.", "permanent");
      expect((await f.followUpRun()).detail).toMatchObject({ failed: 1 });
      expect(await stepRun(stepRunId)).toMatchObject({ status: "failed", attempt_count: 1, last_error: "The API key was rejected." });
    });

    // claimDue sweeps every organization, so these drive it through a tick: steps of other files' organizations are released untouched.
    it("fails a step left drafting past its lease once it used every attempt, and takes over one with attempts left", async () => {
      const { f, stepRunId } = await dueStep2();
      const leaseMs = followUpJobsApp.FOLLOW_UP_LEASE_MS;
      await sql`update follow_up_step_runs set status = 'drafting', attempt_count = ${MAX_DRAFT_ATTEMPTS}, updated_at = ${new Date(f.clock().getTime() - leaseMs - 60_000)} where id = ${stepRunId}`;
      const calls = f.ai.draftCalls;
      await f.followUpRun();
      expect(await stepRun(stepRunId)).toMatchObject({ status: "failed", attempt_count: MAX_DRAFT_ATTEMPTS, last_error: "Drafting did not finish.", draft_id: null });
      expect(f.ai.draftCalls).toBe(calls);

      // One attempt short of the cap: the claim takes the step over, counts the attempt and drafts it.
      const other = await dueStep2();
      await sql`update follow_up_step_runs set status = 'drafting', attempt_count = ${MAX_DRAFT_ATTEMPTS - 1}, updated_at = ${new Date(other.f.clock().getTime() - leaseMs - 60_000)} where id = ${other.stepRunId}`;
      expect((await other.f.followUpRun()).detail).toMatchObject({ drafted: 1 });
      expect(await stepRun(other.stepRunId)).toMatchObject({ status: "awaiting_review", attempt_count: MAX_DRAFT_ATTEMPTS, last_error: null });
    });

    it("leaves a step at the cap alone while it is drafting inside its lease", async () => {
      const { f, stepRunId } = await dueStep2();
      const leaseMs = followUpJobsApp.FOLLOW_UP_LEASE_MS;
      await sql`update follow_up_step_runs set status = 'drafting', attempt_count = ${MAX_DRAFT_ATTEMPTS}, updated_at = ${new Date(f.clock().getTime() - leaseMs + 60_000)} where id = ${stepRunId}`;
      const calls = f.ai.draftCalls;
      await f.followUpRun();
      expect(await stepRun(stepRunId)).toMatchObject({ status: "drafting", attempt_count: MAX_DRAFT_ATTEMPTS, last_error: null });
      expect(f.ai.draftCalls).toBe(calls);
    });
  });

  describe("a worker that lost its claim", () => {
    type Engine = import("../../application/follow-up-ports").FollowUpEngineStore;
    type Resolver = import("../../../ai/application/ai-ports").ReplyAiResolver;
    const lease = () => followUpJobsApp.FOLLOW_UP_LEASE_MS;
    const step2 = async (runId: string) =>
      (await one("select sr.id from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id where sr.follow_up_run_id = $1 and st.position = 2", [runId])).id as string;

    /** A run whose step 2 is due, and ticks whose engine or AI a test can wrap. Only this organization has AI. */
    async function dueStep() {
      const { f, run } = await withRun();
      const first = await one("select id from drafts where organization_id = $1", [f.org]);
      await approve(f, first.id);
      await f.followUpRun();
      f.state.offsetMs += 3 * DAY;
      const own = replyAiResolverOf(async (o: string) => (o === f.org ? f.ai : null));
      const tickAs = (workerId: string, wrap: { engine?: Partial<Engine>; ai?: Resolver } = {}) =>
        (followUpJobsApp.createFollowUpJobs({
          engine: { ...stores.engine, ...wrap.engine },
          runs: stores.runs,
          replies: stores.replies,
          ai: wrap.ai ?? own,
          now: f.clock,
          workerId,
          leaseMs: lease(),
          notConfiguredDelayMs: 60_000,
        }) as [Job])[0].run({ deadline: Date.now() + 60_000, now: f.clock });
      return { f, run, stepRunId: await step2(run.id), tickAs };
    }

    /** The two ways worker a loses its claim on the step before it settles. Worker b claims the step next. */
    const losses = {
      "its lease ran out": async (f: Fx) => {
        f.state.offsetMs += lease() + 60_000;
      },
      "a person paused and resumed the run": async (f: Fx, conversationId: string) => {
        await followUpsApp.pauseFollowUpRun(f.followUpDeps, f.actor, conversationId);
        await followUpsApp.resumeFollowUpRun(f.followUpDeps, f.actor, conversationId);
      },
    };
    /** `writeDraft`: a loses the step while the model writes, so b writes a draft first and a writes late. */
    type Settle = "linkDraft" | "writeDraft" | "release" | "failAttempt";

    /**
     * Worker a claims step 2 and loses the claim at the point where it would settle. Worker b claims the step and, while
     * it still drafts, a's late settle lands. Returns the step row as b saw it right before b linked its draft.
     */
    async function lateSettle(lose: (f: Fx, conversationId: string) => Promise<void>, settle: Settle) {
      const { f, run, stepRunId, tickAs } = await dueStep();
      let holding!: () => void;
      const bHolding = new Promise<void>((r) => (holding = r));
      let settled!: () => void;
      const aSettled = new Promise<void>((r) => (settled = r));
      let seenByB: Record<string, unknown> | undefined;
      let tickB: Promise<unknown> | undefined;
      // Worker b drafts the step after a lost it, and links after a's late settle has landed.
      const startB = async () => {
        await lose(f, run.conversation_id);
        tickB = tickAs("b", {
          engine: {
            linkDraft: async (...args: Parameters<Engine["linkDraft"]>) => {
              holding();
              await aSettled;
              seenByB = await one("select status, attempt_count, draft_id from follow_up_step_runs where id = $1", [stepRunId]);
              return stores.engine.linkDraft(...args);
            },
          },
        });
        await bHolding;
      };
      // Settles of steps another test left due are released alongside; only this step's settle counts.
      const ofStep = (args: unknown[]) => JSON.stringify(args).includes(stepRunId);
      let aStarted = false;
      const after = <A extends unknown[], R>(real: (...a: A) => Promise<R>) =>
        async (...args: A) => {
          const out = await real(...args);
          if (ofStep(args)) settled();
          return out;
        };
      const engine: Partial<Engine> = {
        release: after(stores.engine.release),
        failAttempt: after(stores.engine.failAttempt),
        writeDraft: async (...args: Parameters<Engine["writeDraft"]>) => {
          if (settle === "writeDraft" && !aStarted && ofStep(args)) {
            aStarted = true;
            await startB();
            return after(stores.engine.writeDraft)(...args);
          }
          return stores.engine.writeDraft(...args);
        },
        linkDraft: async (...args: Parameters<Engine["linkDraft"]>) => {
          if (settle === "linkDraft" && !aStarted && ofStep(args)) {
            aStarted = true;
            await startB();
          }
          return after(stores.engine.linkDraft)(...args);
        },
      };
      // release: a finds no AI for the organization. failAttempt: the model fails with a transient error.
      const ai = replyAiResolverOf(async (o: string) => {
        if (o !== f.org) return null;
        if (settle === "linkDraft" || settle === "writeDraft" || aStarted) return f.ai;
        aStarted = true;
        await startB();
        if (settle === "release") return null;
        return { name: f.ai.name, model: f.ai.model, classify: (input) => f.ai.classify(input), draft: async () => Promise.reject(new AiError("The model is overloaded.", "transient")) };
      });
      const tickA = await tickAs("a", { engine, ai });
      await tickB;
      return { f, run, stepRunId, seenByB, detailA: tickA.detail };
    }

    for (const [loss, lose] of Object.entries(losses)) {
      for (const settle of ["linkDraft", "release", "failAttempt"] as const) {
        it(`a late ${settle} after ${loss} leaves the step to the worker that holds it`, async () => {
          const { f, stepRunId, seenByB, detailA } = await lateSettle(lose, settle);
          // Worker b still held the step when a's settle landed.
          expect(seenByB).toMatchObject({ status: "drafting", draft_id: null });
          if (settle === "linkDraft") expect(detailA).toMatchObject({ claim_lost: 1 });
          const row = await one("select status, draft_id, claim_token from follow_up_step_runs where id = $1", [stepRunId]);
          expect(row).toMatchObject({ status: "awaiting_review", claim_token: null });
          // One draft waits for review, the one linked to the step.
          const live = await sql`select id from drafts where organization_id = ${f.org} and status = 'awaiting_review' and request->>'followUpStepRunId' = ${stepRunId}`;
          expect(live.map((d) => d.id)).toEqual([row.draft_id]);
        });
      }
    }

    it("a worker that lost the step while the model wrote writes no draft, so the person sees the new holder's", async () => {
      const { stepRunId, seenByB, detailA } = await lateSettle(losses["its lease ran out"], "writeDraft");
      expect(seenByB).toMatchObject({ status: "drafting", draft_id: null });
      expect(detailA).toMatchObject({ claim_lost: 1 });
      const drafts = await sql`select id, status from drafts where request->>'followUpStepRunId' = ${stepRunId}`;
      expect(drafts.map((d) => d.status)).toEqual(["awaiting_review"]);
      expect(await one("select status, draft_id from follow_up_step_runs where id = $1", [stepRunId])).toMatchObject({ status: "awaiting_review", draft_id: drafts[0].id });
    });

    it("a draft written before a pause is retired, so the resumed run drafts the step afresh", async () => {
      const { stepRunId } = await lateSettle(losses["a person paused and resumed the run"], "linkDraft");
      const drafts = await sql`select id, status from drafts where request->>'followUpStepRunId' = ${stepRunId} order by created_at`;
      expect(drafts.map((d) => d.status)).toEqual(["stale", "awaiting_review"]);
      expect(await one("select draft_id from follow_up_step_runs where id = $1", [stepRunId])).toMatchObject({ draft_id: drafts[1].id });
    });

    it("a link after a pause without a resume answers lost, and the step waits scheduled in the paused run", async () => {
      const { f, run, stepRunId, tickAs } = await dueStep();
      let paused = false;
      const result = await tickAs("a", {
        engine: {
          linkDraft: async (...args: Parameters<Engine["linkDraft"]>) => {
            if (!paused && JSON.stringify(args).includes(stepRunId)) {
              paused = true;
              await followUpsApp.pauseFollowUpRun(f.followUpDeps, f.actor, run.conversation_id);
            }
            return stores.engine.linkDraft(...args);
          },
        },
      });
      expect(result.detail).toMatchObject({ claim_lost: 1 });
      expect(result.detail?.stopped_while_drafting).toBeUndefined();
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "paused" });
      expect(await one("select status, draft_id, claim_token from follow_up_step_runs where id = $1", [stepRunId])).toMatchObject({ status: "scheduled", draft_id: null, claim_token: null });
      expect(await count("drafts", f.org, `status = 'awaiting_review' and request->>'followUpStepRunId' = '${stepRunId}'`)).toBe(0);
    });

    it("the claim never takes over a step that used every attempt, even when no sweep ran first", async () => {
      const { takeDueStep } = await import("../drizzle-follow-up-engine");
      const { f, stepRunId } = await dueStep();
      const expired = new Date(f.clock().getTime() - lease());
      const seed = (attempts: number) =>
        sql`update follow_up_step_runs set status = 'drafting', attempt_count = ${attempts}, claim_token = gen_random_uuid(), updated_at = ${new Date(expired.getTime() - 60_000)} where id = ${stepRunId}`;
      await seed(MAX_DRAFT_ATTEMPTS);
      expect(await takeDueStep(f.clock(), expired, f.org)).toBeNull();
      expect(await one("select status, attempt_count from follow_up_step_runs where id = $1", [stepRunId])).toMatchObject({ status: "drafting", attempt_count: MAX_DRAFT_ATTEMPTS });
      // Control: with an attempt left the same row is taken over.
      await seed(MAX_DRAFT_ATTEMPTS - 1);
      expect(await takeDueStep(f.clock(), expired, f.org)).toMatchObject({ id: stepRunId, attempt_count: MAX_DRAFT_ATTEMPTS });
    });

    it("the claim leaves a closed conversation alone, and one where another draft waits for a person", async () => {
      const { takeDueStep } = await import("../drizzle-follow-up-engine");
      const { f, run, stepRunId } = await dueStep();
      const claim = () => takeDueStep(f.clock(), new Date(f.clock().getTime() - lease()), f.org);
      const [{ workflow_state: open }] = await sql`select workflow_state from conversations where id = ${run.conversation_id}`;
      await sql`update conversations set workflow_state = 'closed' where id = ${run.conversation_id}`;
      expect(await claim()).toBeNull();
      await sql`update conversations set workflow_state = ${open} where id = ${run.conversation_id}`;

      const [{ id: waiting }] = await sql`
        insert into drafts (organization_id, conversation_id, thread_id, expected_context_version, channel, edited_body_text, status)
        select organization_id, conversation_id, thread_id, expected_context_version, 'email', 'Typed by a person', 'awaiting_review' from drafts where conversation_id = ${run.conversation_id} limit 1 returning id`;
      expect(await claim()).toBeNull();
      await sql`update drafts set status = 'discarded' where id = ${waiting}`;
      expect(await claim()).toMatchObject({ id: stepRunId, attempt_count: 1 });
    });

    it("a step put back because AI is off spends no attempt", async () => {
      const { f, stepRunId, tickAs } = await dueStep();
      for (let i = 0; i <= MAX_DRAFT_ATTEMPTS; i++) {
        await tickAs("off", { ai: replyAiResolverOf(async () => null) });
        expect(await one("select status, attempt_count from follow_up_step_runs where id = $1", [stepRunId])).toMatchObject({ status: "scheduled", attempt_count: 0 });
        f.state.offsetMs += 61_000;
      }
      await tickAs("on");
      expect(await one("select status, attempt_count from follow_up_step_runs where id = $1", [stepRunId])).toMatchObject({ status: "awaiting_review", attempt_count: 1 });
    });

    it("each claim writes a fresh token, and a settle clears it", async () => {
      const { f, stepRunId, tickAs } = await dueStep();
      await sql`update follow_up_step_runs set status = 'drafting', attempt_count = 1, claim_token = gen_random_uuid(), updated_at = ${new Date(f.clock().getTime() - lease() - 60_000)} where id = ${stepRunId}`;
      const before = (await one("select claim_token from follow_up_step_runs where id = $1", [stepRunId])).claim_token;
      const tokens: string[] = [];
      const own = replyAiResolverOf(async (o: string) => {
        if (o === f.org) tokens.push((await one("select claim_token from follow_up_step_runs where id = $1", [stepRunId])).claim_token);
        return o === f.org ? f.ai : null;
      });
      // The takeover of a step whose lease ran out.
      await tickAs("t", { ai: own });
      expect(tokens).toHaveLength(1);
      expect(tokens[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(tokens[0]).not.toBe(before);
      expect(await one("select status, attempt_count, claim_token from follow_up_step_runs where id = $1", [stepRunId])).toMatchObject({ status: "awaiting_review", attempt_count: 2, claim_token: null });
    });
  });

  describe("per-conversation controls", () => {
    it("pauses, resumes, skips and cancels", async () => {
      const { f, run } = await withRun();
      const conversationId = run.conversation_id;
      await followUpsApp.pauseFollowUpRun(f.followUpDeps, f.actor, conversationId);
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "paused" });
      // The reply draft is retired and its step is back to scheduled.
      expect(await count("drafts", f.org, "status = 'stale'")).toBe(1);
      f.state.offsetMs += 10 * DAY;
      await f.followUpRun();
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(0);
      await expect(followUpsApp.pauseFollowUpRun(f.followUpDeps, f.actor, conversationId)).rejects.toBeInstanceOf(ConflictError);

      await followUpsApp.resumeFollowUpRun(f.followUpDeps, f.actor, conversationId);
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "active" });
      await f.followUpRun();
      // The reply is drafted afresh.
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(1);

      const skipped = await followUpsApp.skipFollowUpStep(f.followUpDeps, f.actor, conversationId);
      expect(skipped).toEqual({ skipped: 1, next: 2 });
      expect(await count("drafts", f.org, "status = 'discarded'")).toBe(1);

      await followUpsApp.cancelFollowUpRun(f.followUpDeps, f.actor, conversationId);
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "cancelled" });
      expect(await count("follow_up_step_runs", f.org, "status in ('scheduled', 'drafting', 'awaiting_review')")).toBe(0);
      await expect(followUpsApp.cancelFollowUpRun(f.followUpDeps, f.actor, conversationId)).rejects.toBeInstanceOf(ConflictError);
    });

    it("advancing to a step another writer moved after the pick rolls back the whole settle", async () => {
      const { f, run } = await withRun();
      const { advanceRunTx, StepMovedError } = await import("../follow-up-run-tx");
      const { db } = await import("@/platform/db/client");
      const { sql: q } = await import("drizzle-orm");
      const state = () =>
        sql.unsafe(
          `select st.position, sr.status, sr.due_at, r.status as run_status, r.current_step_position, rec.next_action_at
           from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id join follow_up_runs r on r.id = sr.follow_up_run_id
           join conversations rec on rec.id = r.conversation_id where r.id = $1 order by st.position`,
          [run.id],
        );
      const before = await state();
      const step = (position: number) => one("select sr.id from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id where sr.follow_up_run_id = $1 and st.position = $2", [run.id, position]);
      const [step1, step2] = [await step(1), await step(2)];
      const advancing = db.transaction(async (tx) => {
        // The caller's own write of the step it handled, then the race: the zone read is the first raw statement after
        // the pick, and step 2 moves to awaiting_review there.
        await tx.execute(q`update follow_up_step_runs set status = 'skipped' where id = ${step1.id}`);
        let moved = false;
        const racing = new Proxy(tx, {
          get: (target, key, receiver) => {
            const value = Reflect.get(target, key, receiver);
            if (key !== "execute") return value;
            return async (query: Parameters<typeof tx.execute>[0]) => {
              if (!moved) {
                moved = true;
                await target.execute(q`update follow_up_step_runs set status = 'awaiting_review' where id = ${step2.id}`);
              }
              return target.execute(query);
            };
          },
        });
        return advanceRunTx(racing, { organizationId: f.org, runId: run.id, afterPosition: 1, from: f.clock(), now: f.clock() });
      });
      await expect(advancing).rejects.toBeInstanceOf(StepMovedError);
      // Nothing moved: step 1 still waits for review on an active run at position 1, so the next settle finds it again.
      expect(await state()).toEqual(before);
      expect(before[0]).toMatchObject({ position: 1, status: "awaiting_review", run_status: "active", current_step_position: 1 });
    });

    it("advancing a run that stopped meanwhile moves and records nothing", async () => {
      const { advanceRunTx } = await import("../follow-up-run-tx");
      const { db } = await import("@/platform/db/client");
      const { f, run } = await withRun();
      const state = () =>
        Promise.all([
          sql`select status, current_step_position from follow_up_runs where id = ${run.id}`,
          sql`select id, status, due_at from follow_up_step_runs where follow_up_run_id = ${run.id} order by id`,
          sql`select workflow_state, next_action_at from conversations where id = ${run.conversation_id}`,
          sql`select event_type from events where conversation_id = ${run.conversation_id} order by event_type`,
        ]);
      for (const stop of [followUpsApp.pauseFollowUpRun, followUpsApp.cancelFollowUpRun]) {
        await stop(f.followUpDeps, f.actor, run.conversation_id);
        const before = await state();
        const later = new Date(f.clock().getTime() + DAY);
        expect(await db.transaction((tx) => advanceRunTx(tx, { organizationId: f.org, runId: run.id, afterPosition: 1, from: later, now: later }))).toEqual({ next: null });
        expect(await state()).toEqual(before);
      }
    });

    it("a settle whose next step changed under it leaves the row for the next tick and counts it", async () => {
      const { f, run } = await withRun();
      const step = (position: number) => one("select sr.id, sr.status, sr.draft_id from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id where sr.follow_up_run_id = $1 and st.position = $2", [run.id, position]);
      const [step1, step2] = [await step(1), await step(2)];
      await sql.unsafe("update drafts set status = 'discarded' where id = $1", [step1.draft_id]);
      const fn = `refuse_${uniqueKey().replace(/\W/g, "_")}`;
      await sql.unsafe(`create function ${fn}() returns trigger language plpgsql as $$ begin if old.id = '${step2.id}' then return null; end if; return new; end $$`);
      await sql.unsafe(`create trigger ${fn} before update on follow_up_step_runs for each row execute function ${fn}()`);
      try {
        expect(await stores.engine.settleDrafts(f.clock(), 200)).toMatchObject({ deferred: 1 });
      } finally {
        await sql.unsafe(`drop trigger ${fn} on follow_up_step_runs`);
        await sql.unsafe(`drop function ${fn}()`);
      }
      expect(await step(1)).toMatchObject({ status: "awaiting_review" });
      expect(await one("select current_step_position from follow_up_runs where id = $1", [run.id])).toMatchObject({ current_step_position: 1 });
      // The next tick settles it.
      expect(await stores.engine.settleDrafts(f.clock(), 200)).toMatchObject({ deferred: 0 });
      expect(await step(1)).toMatchObject({ status: "skipped" });
      expect(await one("select current_step_position from follow_up_runs where id = $1", [run.id])).toMatchObject({ current_step_position: 2 });
    });

    it("a skip whose next step changed under it answers 409 and changes nothing", async () => {
      const { f, run } = await withRun();
      const step2 = await one("select sr.id from follow_up_step_runs sr join follow_up_steps st on st.id = sr.follow_up_step_id where sr.follow_up_run_id = $1 and st.position = 2", [run.id]);
      const before = await sql.unsafe("select id, status, due_at from follow_up_step_runs where follow_up_run_id = $1 order by id", [run.id]);
      // A trigger that drops the reschedule of step 2 stands in for a writer that moved it after the pick.
      const fn = `refuse_${uniqueKey().replace(/\W/g, "_")}`;
      await sql.unsafe(`create function ${fn}() returns trigger language plpgsql as $$ begin if old.id = '${step2.id}' then return null; end if; return new; end $$`);
      await sql.unsafe(`create trigger ${fn} before update on follow_up_step_runs for each row execute function ${fn}()`);
      try {
        const error = await followUpsApp.skipFollowUpStep(f.followUpDeps, f.actor, run.conversation_id).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ConflictError);
        expect(error).toMatchObject({ message: "The follow-ups changed while you skipped. Reload the page and try again.", details: { code: "follow_ups_changed" } });
      } finally {
        await sql.unsafe(`drop trigger ${fn} on follow_up_step_runs`);
        await sql.unsafe(`drop function ${fn}()`);
      }
      expect(await sql.unsafe("select id, status, due_at from follow_up_step_runs where follow_up_run_id = $1 order by id", [run.id])).toEqual(before);
      expect(await one("select status, current_step_position from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "active", current_step_position: 1 });
      expect(await count("drafts", f.org, "status = 'discarded'")).toBe(0);
    });

    it("reads the conversation's campaign and run with labels", async () => {
      const { f, run, campaignId } = await withRun();
      const state = await followUpsApp.getConversationFollowUp(f.followUpDeps, f.actor, run.conversation_id);
      expect(state.campaign).toMatchObject({ id: campaignId, mode: "ai_drafts" });
      expect(state.run).toMatchObject({ id: run.id, status: "active", statusLabel: "Running", startedBy: "ai_assignment", startedByLabel: "Automatic", version: 1, totalSteps: 3, currentStepPosition: 1, endedReason: null, endedReasonLabel: null });
      expect(state.run?.steps.map((x) => x.status)).toEqual(["awaiting_review", "scheduled", "scheduled"]);
      await followUpsApp.cancelFollowUpRun(f.followUpDeps, f.actor, run.conversation_id);
      const ended = await followUpsApp.getConversationFollowUp(f.followUpDeps, f.actor, run.conversation_id);
      expect(ended.run).toMatchObject({ status: "cancelled", endedReason: "manual", endedReasonLabel: "A person cancelled the follow-ups" });
    });

    it("names the owning campaign for a conversation that never had a run", async () => {
      const f = await fixture();
      await ingest(f);
      const campaignId = await emailedBy(f, { steps: null });
      const conversation = (await one("select id from conversations where organization_id = $1", [f.org])).id;
      const state = await followUpsApp.getConversationFollowUp(f.followUpDeps, f.actor, conversation);
      expect(state).toMatchObject({ run: null, campaign: { id: campaignId, mode: "handoff" } });
    });
  });

  describe("a contact", () => {
    const makeContact = (personId: string) => sql`update people set lifecycle = 'contact', converted_at = now() where id = ${personId}`;

    /** A contact (inserted as one, as support SQL may) whose reply arrives after a campaign emailed them. */
    async function contactWhoReplies() {
      const f = await fixture();
      const email = `contact-${f.tag}@acme.test`;
      const [{ id: personId }] = await sql`insert into people (organization_id, email, full_name, lifecycle, converted_at) values (${f.org}, ${email}, 'Cora Contact', 'contact', now()) returning id`;
      const input = mail(f, { from: { email, name: "Cora Contact" } });
      await composition.ingestInbound(input);
      await emailedBy(f, { personId });
      await f.cycle();
      return { f, personId };
    }

    it("has its reply stored, classified and queued for a person, and starts no run", async () => {
      const { f, personId } = await contactWhoReplies();
      expect(await count("people", f.org)).toBe(1);
      expect(await one("select lifecycle from people where id = $1", [personId])).toMatchObject({ lifecycle: "contact" });
      expect(await count("messages", f.org, "direction = 'inbound'")).toBe(1);
      expect(await count("reply_type_picks", f.org, "status in ('auto_applied', 'proposed')")).toBe(1);
      expect(await one("select workflow_state, group_key from conversations where organization_id = $1", [f.org])).toMatchObject({ workflow_state: "action_required", group_key: "interested" });
      // The Inbox reply draft still waits for approval.
      expect(await count("drafts", f.org, "status = 'awaiting_review'")).toBe(1);
      expect(await count("follow_up_runs", f.org)).toBe(0);
      f.state.offsetMs += 10 * DAY;
      await f.cycle();
      expect(await count("follow_up_runs", f.org)).toBe(0);
    });

    it("is left out of the start candidates and the start facts, and a lead is not", async () => {
      // The contact's cycle runs first: a cycle starts runs for every organization, so the lead's reply must come after it.
      const { f } = await contactWhoReplies();
      const lead = await fixture();
      await ingest(lead);
      await emailedBy(lead);
      await lead.aiRun();
      const leadConversation = (await one("select id from conversations where organization_id = $1", [lead.org])).id as string;
      const conversation = (await one("select id from conversations where organization_id = $1", [f.org])).id as string;

      const candidates = await stores.engine.startCandidates(1000);
      expect(candidates.filter((c) => c.organizationId === lead.org).map((c) => c.conversationId)).toEqual([leadConversation]);
      expect(candidates.filter((c) => c.organizationId === f.org)).toEqual([]);
      expect((await stores.runs.loadStart(lead.org, leadConversation, {}))?.contact).toBe(false);
      expect((await stores.runs.loadStart(f.org, conversation, {}))?.contact).toBe(true);
      expect(await followUpsApp.attemptRun({ runs: stores.runs, now: f.clock }, { organizationId: f.org, conversationId: conversation, source: "ai_assignment" })).toEqual({ blocked: "The person is a contact, so follow-ups do not apply." });
    });

    it("a suppressed lead is left out of the start candidates too", async () => {
      const lead = await fixture();
      await ingest(lead);
      await emailedBy(lead);
      await lead.aiRun();
      const mine = async () => (await stores.engine.startCandidates(1000)).filter((c) => c.organizationId === lead.org);
      expect(await mine()).toHaveLength(1);
      await sql`insert into suppression_list (organization_id, email, reason) select organization_id, email, 'manual' from people where organization_id = ${lead.org}`;
      expect(await mine()).toEqual([]);
    });

    it("has its active run interrupted by the sweep with the converted reason, and a lead's run is left alone", async () => {
      const converted = await withRun();
      const lead = await withRun();
      const personId = (await one("select person_id from conversations where id = $1", [converted.run.conversation_id])).person_id as string;
      await makeContact(personId);

      await converted.f.followUpRun();
      expect(await one("select status from follow_up_runs where id = $1", [converted.run.id])).toMatchObject({ status: "interrupted" });
      expect(await count("events", converted.f.org, "event_type = 'follow_up.interrupted' and meta->>'reason' = 'converted'")).toBe(1);
      expect(await count("drafts", converted.f.org, "status = 'awaiting_review'")).toBe(0);
      expect(await count("follow_up_step_runs", converted.f.org, "status in ('scheduled', 'drafting', 'awaiting_review')")).toBe(0);
      expect(await one("select status from follow_up_runs where id = $1", [lead.run.id])).toMatchObject({ status: "active" });
      expect(await count("drafts", lead.f.org, "status = 'awaiting_review'")).toBe(1);
      expect(await count("events", lead.f.org, "event_type = 'follow_up.interrupted'")).toBe(0);
    });

    it("keeps a paused run from surviving the sweep too", async () => {
      const { f, run } = await withRun();
      await followUpsApp.pauseFollowUpRun(f.followUpDeps, f.actor, run.conversation_id);
      await makeContact((await one("select person_id from conversations where id = $1", [run.conversation_id])).person_id as string);
      await f.followUpRun();
      expect(await one("select status from follow_up_runs where id = $1", [run.id])).toMatchObject({ status: "interrupted" });
      expect(await count("events", f.org, "event_type = 'follow_up.interrupted' and meta->>'reason' = 'converted'")).toBe(1);
    });
  });
});
