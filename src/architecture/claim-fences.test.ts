import path from "node:path";
import { describe, expect, it } from "vitest";
import { sourceFiles } from "./context-layers";
import { tableCatalog } from "./db-statements";
import { claimMethodsWithoutFence, FENCED_TABLES, fencedTableWritesWithoutFence, leaseWritesWithoutToken, sourceOf } from "./claim-fences";

/**
 * Lease queues follow one rule: a worker that lost its claim changes neither the row a later claim holds nor that
 * claim's result. A claim writes a fresh `claim_token`, and every statement that ends or uses the claim filters with
 * `heldBy`, or `heldSince` in a queue without an attempt counter (src/platform/db/claim.ts). Three scans hold the rule:
 * (a) a statement that writes a lease status (`running`, `drafting`, `processing`) also writes `claim_token`;
 * (b) a store method that takes a claim (a type with `claimToken`, or one that holds such a type) calls one of
 *     them, or sits in CLAIM_NOT_CHECKED with the reason;
 * (c) a statement that updates, deletes or upserts a fenced table (`FENCED_TABLES`) calls one of them, or
 *     its method sits in FENCE_EXEMPT with the reason it may write without a claim.
 */

const ROOT = path.resolve(__dirname, "../..");
const sources = [...sourceFiles(path.join(ROOT, "src/contexts")), ...sourceFiles(path.join(ROOT, "src/platform"))].map((file) => sourceOf(path.relative(ROOT, file)));

/** Store methods that take a claim and never check it, and why that is right. */
const CLAIM_NOT_CHECKED: Record<string, string> = {
  "src/contexts/grid/enrichment/infrastructure/enrichment-worker-store.ts#loadCell": "Reads the cell the job is for. It writes nothing.",
  "src/contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#markSubmitted":
    "Records an action the vendor already runs on the account. It blocks the account until it settles, whoever holds the search by then.",
  "src/contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#returnAllowance": "Gives rows back to the account's daily allowance. It does not touch the search.",
};

/** Methods that update, delete or upsert a fenced table without holding a claim, and why that is right. */
const FENCE_EXEMPT: Record<string, string> = {
  "src/contexts/mia/infrastructure/drizzle-mia-store.ts#claim": "Takes the claim: it writes the fresh token.",
  "src/contexts/mia/infrastructure/drizzle-mia-store.ts#requestCancel":
    "A person stops a run. A running one only gets its stop mark, which its worker reads and acts on. One that no worker holds ends here, under the row lock.",
  "src/contexts/mia/infrastructure/drizzle-mia-store.ts#cancelFitBatch":
    "A person stops a batch of fit checks, as `requestCancel` stops one run: a running check gets its stop mark, and one that no worker holds ends here.",
  "src/contexts/mia/infrastructure/drizzle-mia-chat-store.ts#releaseMiaOfMemberTx":
    "A member leaves, so their runs stop as `requestCancel` stops one: a running run gets its stop mark, and one that no worker holds ends here.",
  "src/contexts/conversations/after-reply/infrastructure/drizzle-follow-up-engine.ts#claimDue":
    "The expiry sweep before the claim: it fails steps whose lease ran out on the last attempt and clears their token. A worker still on that attempt finds the step no longer drafting, so its settles change nothing.",
  "src/contexts/conversations/after-reply/infrastructure/drizzle-follow-up-engine.ts#takeDueStep":
    "Takes the claim: it writes the fresh token.",
  "src/contexts/conversations/after-reply/infrastructure/drizzle-follow-up-engine.ts#settleDrafts":
    "Reconcile: it moves `awaiting_review` steps by the fate of their draft. The link that put them there ended the claim and cleared the token.",
  "src/contexts/conversations/after-reply/infrastructure/drizzle-follow-up-store.ts#pause":
    "A person's pause: it moves the run's open steps back to `scheduled`, a drafting one included, and clears the token. The pause ends the claim, so the worker's late settle changes nothing.",
  "src/contexts/conversations/after-reply/infrastructure/drizzle-follow-up-store.ts#resume":
    "A person's resume: it moves the due time of `scheduled` steps, which no claim holds.",
  "src/contexts/conversations/after-reply/infrastructure/drizzle-follow-up-store.ts#skipStep":
    "A person's skip: it refuses a `drafting` step, so it skips a step no claim holds.",
  "src/contexts/conversations/after-reply/infrastructure/follow-up-run-tx.ts#advanceRunTx":
    "Schedules the step after a settled one. That step is `scheduled` or `failed`, which no claim holds.",
  "src/contexts/conversations/after-reply/infrastructure/follow-up-stop.ts#endRunCountingTx":
    "A stop: it cancels the run's open steps, a drafting one included, and clears the token. The stop ends the claim, so the worker's late settle changes nothing.",
  "src/contexts/conversations/ai/infrastructure/drizzle-ai-job-worker-store.ts#claim":
    "Takes the claim: it writes the fresh token. Its first statement is the expiry sweep, which fails jobs whose lease ran out on the last attempt and clears their token.",
  "src/contexts/conversations/ai/infrastructure/drizzle-ai-job-store.ts#requeue":
    "Admin and sweep requeue. It moves failed and skipped rows only, which no claim holds, and clears the token.",
  "src/contexts/conversations/infrastructure/restart-conversation-work.ts#queuePickDraftTx":
    "A person's pick: it requeues a finished job (token cleared) or marks a running one `rerun` in its payload, which the holder's own settle reads.",
  "src/contexts/conversations/infrastructure/drizzle-reply-handling-store.ts#undoReplyTypePick":
    "Stop on undo: it fails queued draft jobs, which no claim holds, and drops the rerun mark of a running one without ending its claim.",
  "src/contexts/conversations/infrastructure/person-purge.ts#purgePersonHandling":
    "Contact purge: it deletes the person's jobs and leaves a running job with a live lease alone.",
  "src/contexts/outreach/linkedin/infrastructure/drizzle-linkedin-inbound-store.ts#claimReplayable":
    "Takes the claim: it writes the fresh token.",
  "src/contexts/outreach/linkedin/infrastructure/drizzle-linkedin-inbound-store.ts#failStoppedAtCap":
    "Expiry sweep: it fails rows whose lease ran out on the last attempt, which no worker holds any more, and clears their token.",
  "src/contexts/outreach/linkedin/infrastructure/drizzle-linkedin-operations-store.ts#requeueFailedWebhooks":
    "Admin requeue. It moves failed rows only, which no claim holds, and clears the token.",
  "src/contexts/outreach/email/infrastructure/drizzle-inbound-store.ts#recordMessageGone":
    "Gmail rows of the same table. The mailbox sync writes them under its own mailbox lease; they never take a claim.",
  "src/contexts/outreach/email/infrastructure/drizzle-inbound-store.ts#clearMessageFailure":
    "Gmail rows of the same table. The mailbox sync writes them under its own mailbox lease; they never take a claim.",
  "src/contexts/outreach/email/infrastructure/drizzle-inbound-store.ts#recordMessageFailure":
    "Gmail rows of the same table: the upsert that counts a failed message. The mailbox sync writes them under its own mailbox lease; they never take a claim.",
  "src/contexts/outreach/infrastructure/drizzle-inbound-review-store.ts#requestRetry":
    "Admin retry from the inbound review. It moves dead and dismissed rows only, which no claim holds, and clears the token.",
  "src/contexts/outreach/infrastructure/drizzle-inbound-review-store.ts#dismiss":
    "Admin dismiss from the inbound review. It moves dead, retrying and queued rows only (status failed or pending), which no claim holds.",
  "src/contexts/grid/enrichment/infrastructure/enrichment-run-store.ts#cancel":
    "A person stops a table's runs. It deletes queued and waiting jobs only, which no claim holds.",
  "src/contexts/grid/enrichment/infrastructure/enrichment-run-store.ts#retryFailed":
    "A person's retry. It moves failed jobs only, which no claim holds, and clears the token.",
  "src/contexts/grid/enrichment/infrastructure/enrichment-store-shared.ts#enqueueIn":
    "Queues cells. It leaves a running job alone and clears the token of the ones it queues again.",
  "src/contexts/grid/enrichment/infrastructure/enrichment-worker-store.ts#claim":
    "Takes the claim: it writes the fresh token. Its first statement is the expiry sweep, which fails jobs whose lease ran out on the last attempt and clears their token.",
  "src/contexts/grid/infrastructure/drizzle-column-store.ts#remove":
    "A person deletes a column, and its jobs go with it, a running one included. The worker's late settle finds no job and changes nothing.",
  "src/contexts/grid/infrastructure/drizzle-column-store.ts#update":
    "A column that no longer runs drops its jobs, a running one included. The worker's late settle finds no job and changes nothing.",
  "src/contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-batch-store.ts#removeQueries":
    "A person removes searches. It refuses while one of them runs, under the row locks.",
  "src/contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-batch-store.ts#rerunFailed":
    "A person's rerun. It moves failed searches only, which no claim holds, and clears the token.",
  "src/contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-batch-store.ts#runNow":
    "A person's Run now. It moves paused and queued searches and clears the token, except while the vendor still runs a read: that read settles with the token it started under.",
  "src/contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#apply":
    "A person pauses, cancels or resumes a search. A pause or cancel changes the status alone, and the holder's settle reads it. A resume clears the token, except while the vendor still runs a read: that read settles with the token it started under.",
  "src/contexts/outreach/linkedin/infrastructure/drizzle-linkedin-search-store.ts#claimPage":
    "Takes the claim: it writes the fresh token. Before that it notes on a due search, under the row lock, why no account can read it.",
  "src/platform/jobs/failure-log.ts#clearTickFailures":
    "Rows of the tick failure log, which share the table. No claim ever takes them.",
  "src/platform/jobs/failure-log.ts#recordTickFailure":
    "Rows of the tick failure log, which share the table. No claim ever takes them.",
  "src/platform/jobs/heartbeat.ts#write":
    "The scheduler's heartbeat row, which shares the table. No claim ever takes it.",
  "src/platform/jobs/slots.ts#claimSlot":
    "Takes the claim: it writes the fresh token.",
  "src/platform/jobs/prune.ts#deleteBatches":
    "Retention prune. Its table comes from `sqlName`, and it deletes finished rows only: done, skipped and failed inbound events, succeeded AI jobs.",
};

describe("claim fences", () => {
  it("cover every table that declares a claim_token", () => {
    const { names, claimed } = tableCatalog();
    const declared = [...names].filter(([, drizzle]) => claimed.has(drizzle)).map(([raw, drizzle]) => ({ drizzle, raw }));
    const byName = (a: { raw: string }, b: { raw: string }) => a.raw.localeCompare(b.raw);
    expect([...FENCED_TABLES].sort(byName), "Add the new queue to FENCED_TABLES in src/architecture/claim-fences.ts, so the scans below read its writes.").toEqual(declared.sort(byName));
  });

  it("every statement that writes a lease status writes claim_token", () => {
    expect(leaseWritesWithoutToken(sources), "Set `claimToken: randomUUID()` in the same statement that takes the lease, and return it with the claim.").toEqual([]);
  });

  it("every store method that takes a claim calls heldBy or heldSince, or has a reason", () => {
    const { unfenced, checked } = claimMethodsWithoutFence(sources);
    expect(unfenced, "Filter the write with `heldBy(<table>, claim)` from @/platform/db, so a worker whose lease ran out changes nothing. A listed method that is fenced now leaves CLAIM_NOT_CHECKED.").toEqual(Object.keys(CLAIM_NOT_CHECKED).sort());
    // The scan found the ports it guards. A rename that hides them from it fails here.
    expect(checked).toEqual(
      expect.arrayContaining([
        "AiJobWorkerStore.complete",
        "AiJobWorkerStore.fail",
        "AiJobWorkerStore.retry",
        "AiJobWorkerStore.release",
        "AiJobWorkerStore.skipOverCap",
        "AiJobWorkerStore.finishClassification",
        "AiJobWorkerStore.insertDraft",
        "LinkedInInboundStore.finish",
        "LinkedInInboundStore.fail",
        "FollowUpEngineStore.release",
        "FollowUpEngineStore.failAttempt",
        "FollowUpEngineStore.linkDraft",
        "GridWorkerStore.succeed",
        "GridWorkerStore.fail",
        "LinkedInSearchEngineStore.recordPage",
        "LinkedInSearchEngineStore.release",
      ]),
    );
  });

  it("every update or delete of a fenced table calls heldBy, or has a reason", () => {
    expect(fencedTableWritesWithoutFence(sources), "Put `heldBy(<table>, claim)` in the WHERE clause of this statement. A writer that holds no claim (a person's cancel, a sweep) needs an entry in FENCE_EXEMPT with its reason.").toEqual(Object.keys(FENCE_EXEMPT).sort());
  });
});

describe("claim fence scans catch a missing fence", () => {
  const ports = sourceOf(
    "fixture/ports.ts",
    `export interface Lease { id: string; attempts: number; claimToken: string }
     export interface Settle { lease: Lease; note: string }
     export interface QueueStore {
       claim(now: Date): Promise<Lease | null>;
       done(lease: Lease, now: Date): Promise<void>;
       settle(input: Settle): Promise<void>;
       list(): Promise<Lease[]>;
     }`,
  );

  it("(a) flags a raw and a Drizzle lease write without claim_token, and passes the ones with it", () => {
    const store = sourceOf(
      "fixture/store.ts",
      `const RUNNING = "running";
       export const store = {
         async rawClaim() { await db.execute(sql\`update queue q set status = 'processing', attempts = q.attempts + 1 where q.id = \${id}\`); },
         async drizzleClaim() { await db.update(queue).set({ status: RUNNING, attempts: 1 }); },
         async insertClaim() { await db.insert(queue).values({ status: "drafting" }); },
         async fencedRaw() { await db.execute(sql\`update queue q set status = 'processing', claim_token = gen_random_uuid() where q.id = \${id}\`); },
         async fencedDrizzle() { await db.update(queue).set({ status: "running", ...TOKEN }); },
         async notLease() { await db.update(queue).set({ status: "failed" }).where(sql\`status = 'running'\`); },
       };
       const TOKEN = { claimToken: null };`,
    );
    expect(leaseWritesWithoutToken([store])).toEqual(["fixture/store.ts#drizzleClaim", "fixture/store.ts#insertClaim", "fixture/store.ts#rawClaim"]);
  });

  it("(b) flags a claim method that skips heldBy, directly or in a claim held by another type", () => {
    const store = sourceOf(
      "fixture/store.ts",
      `const held = (lease: Lease) => and(eq(queue.id, lease.id), heldBy("queue", lease));
       export function createStore(): QueueStore {
         return {
           async claim(now) { return null; },
           async done(lease, now) { await db.update(queue).set({ status: "done" }).where(eq(queue.id, lease.id)); },
           async settle(input) { await db.update(queue).set({ status: "done" }).where(held(input.lease)); },
           async list() { return []; },
         };
       }`,
    );
    expect(claimMethodsWithoutFence([ports, store])).toEqual({ unfenced: ["fixture/store.ts#done"], checked: ["QueueStore.done", "QueueStore.settle"] });
  });

  it("(c) flags an update of a fenced table outside a fenced method", () => {
    const store = sourceOf(
      "fixture/store.ts",
      `export const store = {
         async stop(id: string) { await db.update(aiJobs).set({ status: "failed" }).where(eq(aiJobs.id, id)); },
         async purge(id: string) { await tx.execute(sql\`delete from inbound_events where id = \${id}\`); },
         async done(job: Job) { await db.update(aiJobs).set({ status: "succeeded" }).where(heldBy("ai_jobs", job)); },
         async other(id: string) { await db.update(drafts).set({ status: "stale" }).where(eq(drafts.id, id)); },
       };`,
    );
    expect(fencedTableWritesWithoutFence([store])).toEqual(["fixture/store.ts#purge", "fixture/store.ts#stop"]);
  });

  it("(c) sees aliases, quoted, qualified and interpolated table names, upserts and a dynamic table, statement by statement", () => {
    const store = sourceOf(
      "fixture/store.ts",
      `const p = inboundEvents;
       export const store = {
         async alias(id: string) { await db.update(p).set({ attempts: 0 }).where(eq(p.id, id)); },
         async namespace(id: string) { await db.update(schema.aiJobs).set({ attempts: 0 }).where(eq(schema.aiJobs.id, id)); },
         async quoted() { await db.execute(sql\`update "ai_jobs" j set attempts = 0\`); },
         async qualified() { await db.execute(sql\`delete from public.inbound_events where id = \${id}\`); },
         async interpolated() { await db.execute(sql\`update \${aiJobs} set attempts = 0\`); },
         async rawUpsert() { await db.execute(sql\`insert into ai_jobs (id) values (\${id}) on conflict (id) do update set attempts = 0\`); },
         async drizzleUpsert() { await db.insert(aiJobs).values({ id }).onConflictDoUpdate({ target: aiJobs.id, set: { attempts: 0 } }); },
         async dynamic(table: string) { await db.execute(sql\`delete from \${sql.raw(table)} where id = \${id}\`); },
         async insertOnly() { await db.insert(aiJobs).values({ id }).onConflictDoNothing(); },
         async mixed(job: Job) {
           await db.update(aiJobs).set({ status: "succeeded" }).where(heldBy("ai_jobs", job));
           await db.update(aiJobs).set({ attempts: 0 }).where(eq(aiJobs.id, job.id));
         },
       };`,
    );
    expect(fencedTableWritesWithoutFence([store])).toEqual(
      ["alias", "drizzleUpsert", "dynamic", "interpolated", "mixed", "namespace", "qualified", "quoted", "rawUpsert"].map((m) => `fixture/store.ts#${m}`),
    );
  });
});
