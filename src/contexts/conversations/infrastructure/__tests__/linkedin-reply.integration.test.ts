import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { InboundLinkedInInput } from "../../application/linkedin-ports";
import type { LinkedInReplySendDeps } from "../../application/linkedin-reply";
import type { LinkedInReplySender } from "../../application/linkedin-reply-ports";
import type { FakeLinkedInGateway } from "@/contexts/outreach/linkedin/infrastructure/fake-linkedin-gateway";
import { ConflictError, NotFoundError, type Actor } from "@/shared/errors";
import { createTestOrg, describeDb, dropOrgs, testSql, uniqueKey, useTestEnv, waitForLockWaiters, type TestOrg } from "@/test-support/db";

describeDb("LinkedIn conversation replies", () => {
  useTestEnv();
  const sql = testSql({ max: 6 });
  let composition: typeof import("../composition");
  let app: typeof import("../../application/linkedin-reply");
  let store: typeof import("../drizzle-linkedin-reply-store").drizzleLinkedInReplyStore;
  let makeSender: typeof import("../linkedin-reply-sender").createLinkedInReplySender;
  let Fake: typeof import("@/contexts/outreach/linkedin/infrastructure/fake-linkedin-gateway").FakeLinkedInGateway;
  let resolveApp: typeof import("../../application/reply-management");
  let replyStore: typeof import("../drizzle-reply-store").drizzleReplyStore;
  let unread: typeof import("../drizzle-unread-store").drizzleUnreadStore;
  let inboxApp: typeof import("../../application/inbox");
  const orgs: TestOrg[] = [];
  let counter = 0;

  async function fixture(opts: { gap?: number } = {}) {
    const tag = uniqueKey();
    const created = await createTestOrg(sql, "LI reply");
    orgs.push(created);
    const { organizationId: org, userId: user } = created;
    const [{ id: account }] = await sql`
      insert into linkedin_accounts (organization_id, provider_account_id, linkedin_id, name, status)
      values (${org}, ${"acct-" + tag}, ${"ACo-" + tag}, 'Jo Owner', 'connected') returning id`;
    // Tests send more than one message in a row, so the gap between replies is off unless a test asks for it.
    await sql`insert into channel_settings (organization_id, channel, values) values (${org}, 'linkedin', ${sql.json({ replyGapSeconds: opts.gap ?? 0 })})`;
    const fake: FakeLinkedInGateway = new Fake();
    const n = ++counter;
    const input: InboundLinkedInInput = {
      organizationId: org,
      accountRef: account,
      accountName: "Jo Owner",
      providerThreadId: `chat-${tag}-${n}`,
      providerMessageId: `msg-${tag}-${n}`,
      counterparty: { providerId: `ACo-lead-${n}`, name: "Ada Lovelace", profileUrl: `https://www.linkedin.com/in/ada-${tag}`, slug: `ada-${tag}` },
      personId: null,
      bodyText: "Sounds good, tell me more",
      receivedAt: new Date(),
    };
    const ingested = await composition.ingestInboundLinkedInMessage(input);
    const actor: Actor = { userId: user, organizationId: org, role: "member" };
    const deps: LinkedInReplySendDeps = { store, sender: makeSender(fake), now: () => new Date() };
    return { org, user, account: account as string, actor, fake, deps, tag, threadId: ingested.threadId, personId: ingested.personId, input };
  }
  type Fx = Awaited<ReturnType<typeof fixture>>;

  const key = () => `key-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  const one = async (query: string, params: unknown[]) => (await sql.unsafe(query, params as never[]))[0];
  const count = async (table: string, org: string, where = "true") => Number((await sql.unsafe(`select count(*)::int as n from ${table} where organization_id = $1 and ${where}`, [org]))[0].n);
  const send = (f: Fx, text = "Happy to share more.", k = key()) => app.sendLinkedInReply(f.deps, f.actor, f.threadId, { text, idempotencyKey: k });
  /** Makes unsettled attempts old enough for the reconcile pass. */
  const age = (f: Fx, minutes: number) => sql`update send_attempts set created_at = created_at - ${minutes + " minutes"}::interval, updated_at = updated_at - ${minutes + " minutes"}::interval where organization_id = ${f.org}`;

  beforeAll(async () => {
    composition = await import("../composition");
    app = await import("../../application/linkedin-reply");
    store = (await import("../drizzle-linkedin-reply-store")).drizzleLinkedInReplyStore;
    makeSender = (await import("../linkedin-reply-sender")).createLinkedInReplySender;
    Fake = (await import("@/contexts/outreach/linkedin/infrastructure/fake-linkedin-gateway")).FakeLinkedInGateway;
    resolveApp = await import("../../application/reply-management");
    replyStore = (await import("../drizzle-reply-store")).drizzleReplyStore;
    unread = (await import("../drizzle-unread-store")).drizzleUnreadStore;
    inboxApp = await import("../../application/inbox");
  });

  afterAll(async () => {
    await dropOrgs(sql, orgs);
    await sql.end();
  });

  it("a retry that spells the draft id in uppercase replays the send", async () => {
    const f = await fixture();
    const [{ id: conversationId, version }] = await sql`select r.id, r.context_version as version from conversations r join threads c on c.conversation_id = r.id where c.id = ${f.threadId}`;
    const [{ id: draftId }] = await sql`
      insert into drafts (organization_id, conversation_id, thread_id, expected_context_version, channel, ai_body_text, status)
      values (${f.org}, ${conversationId}, ${f.threadId}, ${version}, 'linkedin', 'Happy to share more.', 'awaiting_review') returning id`;
    const k = key();
    const first = await app.sendLinkedInReply(f.deps, f.actor, f.threadId, { text: "Happy to share more.", idempotencyKey: k, draftId, revision: 1 });
    expect(first.status).toBe("sent");
    const retry = await app.sendLinkedInReply(f.deps, f.actor, f.threadId, { text: "Happy to share more.", idempotencyKey: k, draftId: (draftId as string).toUpperCase(), revision: 1 });
    expect(retry).toMatchObject({ status: "sent", replayed: true });
    expect(f.fake.messages).toHaveLength(1);
  });

  it("claims before the call, sends once, stores the message and moves the conversation to waiting", async () => {
    const f = await fixture();
    let seenDuringCall: unknown = null;
    const inner = f.deps.sender;
    f.deps.sender = {
      ...inner,
      async send(input) {
        // The ledger row and the draft state must exist before the provider is asked to send.
        seenDuringCall = { attempt: await one("select status, provider from send_attempts where organization_id = $1", [f.org]), draft: await one("select status from drafts where organization_id = $1", [f.org]) };
        return inner.send(input);
      },
    };
    const result = await send(f);
    expect(result).toMatchObject({ status: "sent", replayed: false });
    expect(seenDuringCall).toEqual({ attempt: { status: "sending", provider: "linkedin" }, draft: { status: "sending" } });
    expect(f.fake.messages).toHaveLength(1);
    expect(f.fake.messages[0]).toMatchObject({ text: "Happy to share more.", chat: f.input.providerThreadId });
    expect(await one("select status from send_attempts where organization_id = $1", [f.org])).toMatchObject({ status: "sent" });
    expect(await one("select status from drafts where organization_id = $1", [f.org])).toMatchObject({ status: "sent" });
    const out = await one("select * from messages where organization_id = $1 and direction = 'outbound'", [f.org]);
    expect(out).toMatchObject({ channel: "linkedin", account_ref: f.account, body_text: "Happy to share more.", to_address: "Ada Lovelace" });
    expect(await one("select workflow_state from conversations where organization_id = $1", [f.org])).toMatchObject({ workflow_state: "waiting" });
  });

  it("sends once for a double click with the same key, and for two clicks racing", async () => {
    const f = await fixture();
    const k = key();
    const results = await Promise.all([send(f, "Once only", k), send(f, "Once only", k), send(f, "Once only", k)]);
    expect(f.fake.messages).toHaveLength(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await count("send_attempts", f.org)).toBe(1);
    // A click after the first finished replays the stored outcome.
    expect(await send(f, "Once only", k)).toMatchObject({ status: "sent", replayed: true });
    expect(f.fake.messages).toHaveLength(1);
  });

  it("lets only one of two workers with different keys send while the first is in flight", async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const inner = f.deps.sender;
    const slow: LinkedInReplySender = { ...inner, send: async (input) => { calls += 1; await gate; return inner.send(input); } };
    const first = app.sendLinkedInReply({ ...f.deps, sender: slow }, f.actor, f.threadId, { text: "First", idempotencyKey: key() });
    // Wait until the first holds its claim.
    for (let i = 0; i < 100 && calls === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
    await expect(send(f, "Second", key())).rejects.toBeInstanceOf(ConflictError);
    release();
    expect(await first).toMatchObject({ status: "sent" });
    expect(f.fake.messages.map((m) => m.text)).toEqual(["First"]);
    // Once it finished, a new message is a new decision.
    expect(await send(f, "Third")).toMatchObject({ status: "sent" });
    expect(f.fake.messages).toHaveLength(2);
  });

  it("ends a lost response in delivery_uncertain, never resends, and reconcile finds the delivered message", async () => {
    const f = await fixture();
    f.fake.messageBehavior = () => "timeout-after-accept";
    const k = key();
    const result = await send(f, "Did this arrive?", k);
    expect(result).toMatchObject({ status: "delivery_uncertain" });
    expect(f.fake.messages).toHaveLength(1);
    expect(await one("select status from drafts where organization_id = $1", [f.org])).toMatchObject({ status: "delivery_uncertain" });

    // The same key replays; a new key is refused until a person settles it. The provider is not called again.
    expect(await send(f, "Did this arrive?", k)).toMatchObject({ status: "delivery_uncertain", replayed: true });
    await expect(send(f, "Did this arrive?", key())).rejects.toBeInstanceOf(ConflictError);
    expect(f.fake.messages).toHaveLength(1);

    // Too fresh to look at, then old enough: the chat holds the message.
    expect(await app.reconcileLinkedInReplies(f.deps)).toMatchObject({ checked: 0 });
    await age(f, 11);
    const report = await app.reconcileLinkedInReplies(f.deps);
    expect(report).toMatchObject({ found: 1 });
    expect(await one("select status, reconciliation_note from send_attempts where organization_id = $1", [f.org])).toMatchObject({ status: "reconciled" });
    expect(await count("messages", f.org, "direction = 'outbound'")).toBe(1);
    expect(f.fake.messages).toHaveLength(1);
  });

  it("keeps an unprovable send for a person, who can mark it not delivered and send again", async () => {
    const f = await fixture();
    f.fake.messageBehavior = () => "timeout-lost";
    expect(await send(f, "Lost one")).toMatchObject({ status: "delivery_uncertain" });
    expect(f.fake.messages).toHaveLength(0);
    await age(f, 11);
    // Already uncertain: reconcile looks, finds nothing, and does not change or resend it.
    expect(await app.reconcileLinkedInReplies(f.deps)).toMatchObject({ checked: 1, found: 0 });
    expect(await one("select status from send_attempts where organization_id = $1", [f.org])).toMatchObject({ status: "delivery_uncertain" });
    expect(f.fake.messages).toHaveLength(0);

    const draft = await one("select id from drafts where organization_id = $1", [f.org]);
    await resolveApp.resolveUncertainSend({ store: replyStore, now: () => new Date() } as never, f.actor, draft.id, { outcome: "not_delivered", note: "Not in the chat on LinkedIn." });
    f.fake.messageBehavior = () => "ok";
    expect(await send(f, "Lost one")).toMatchObject({ status: "sent" });
    expect(f.fake.messages).toHaveLength(1);
  });

  it("turns a send stuck in sending uncertain after 30 minutes, and never sends it", async () => {
    const f = await fixture();
    // The claim committed and the process died before LinkedIn answered.
    const begun = await store.begin({ organizationId: f.org, threadId: f.threadId, text: "Stuck one", idempotencyKey: key(), actorUserId: f.user, now: new Date() });
    expect(begun.kind).toBe("started");
    const state = async () => ({
      attempt: (await one("select status from send_attempts where organization_id = $1", [f.org])).status,
      draft: (await one("select status from drafts where organization_id = $1", [f.org])).status,
    });

    await age(f, 11);
    await app.reconcileLinkedInReplies(f.deps);
    expect(await state()).toEqual({ attempt: "sending", draft: "sending" });

    await age(f, 20);
    await app.reconcileLinkedInReplies(f.deps);
    expect(await state()).toEqual({ attempt: "delivery_uncertain", draft: "delivery_uncertain" });
    expect(f.fake.messages).toHaveLength(0);
    expect(await count("messages", f.org, "direction = 'outbound'")).toBe(0);
  });

  it("turns a stuck send uncertain after 30 minutes when LinkedIn cannot be checked, and counts it once", async () => {
    const f = await fixture();
    const begun = await store.begin({ organizationId: f.org, threadId: f.threadId, text: "Stuck offline", idempotencyKey: key(), actorUserId: f.user, now: new Date() });
    expect(begun.kind).toBe("started");
    const offline = { ...f.deps, sender: { ...f.deps.sender, available: async () => false } };

    await age(f, 11);
    expect(await app.reconcileLinkedInReplies(offline)).toMatchObject({ uncertain: 0, waiting: 1 });
    expect(await one("select status from send_attempts where organization_id = $1", [f.org])).toMatchObject({ status: "sending" });

    await age(f, 20);
    expect(await app.reconcileLinkedInReplies(offline)).toMatchObject({ uncertain: 1, waiting: 0 });
    expect(await one("select status, error from send_attempts where organization_id = $1", [f.org])).toMatchObject({ status: "delivery_uncertain", error: "The send never reported an outcome and LinkedIn could not be checked." });
    expect(await one("select status from drafts where organization_id = $1", [f.org])).toMatchObject({ status: "delivery_uncertain" });

    await age(f, 11);
    expect(await app.reconcileLinkedInReplies(offline)).toMatchObject({ uncertain: 0, waiting: 1 });
    expect(f.fake.messages).toHaveLength(0);
  });

  it("lists a stuck send ahead of older uncertain ones, so they cannot fill the limit", async () => {
    const older = await fixture();
    older.fake.messageBehavior = () => "timeout-lost";
    await send(older, "Older");
    await age(older, 120);
    const stuck = await fixture();
    const begun = await store.begin({ organizationId: stuck.org, threadId: stuck.threadId, text: "Stuck", idempotencyKey: key(), actorUserId: stuck.user, now: new Date() });
    expect(begun.kind).toBe("started");
    await age(stuck, 31);

    const listed = (await store.listUnsettled(new Date(), 1000)).map((item) => item.send.organizationId);
    expect(listed).toContain(older.org);
    expect(listed.indexOf(stuck.org)).toBeLessThan(listed.indexOf(older.org));
  });

  it("reads the uncertain send checked longest ago first, so a full batch cannot hide the rest", async () => {
    const first = await fixture();
    const second = await fixture();
    for (const f of [first, second]) {
      f.fake.messageBehavior = () => "timeout-lost";
      expect(await send(f, "Lost one")).toMatchObject({ status: "delivery_uncertain" });
      await age(f, 60);
    }
    const order = async () => {
      const rows = await store.listUnsettled(new Date(Date.now() + 60_000), 10_000);
      return rows.filter((r) => r.send.organizationId === first.org || r.send.organizationId === second.org).map((r) => r.send.organizationId);
    };
    const [oldest] = await order();
    const [row] = (await store.listUnsettled(new Date(Date.now() + 60_000), 10_000)).filter((r) => r.send.organizationId === oldest);
    await store.noteChecked(row.send, new Date());
    expect((await order())[1]).toBe(oldest);
  });

  it("settles an uncertain send a person confirms as delivered, as a LinkedIn message", async () => {
    const f = await fixture();
    f.fake.messageBehavior = () => "timeout-lost";
    await send(f, "Confirm me");
    const draft = await one("select id from drafts where organization_id = $1", [f.org]);
    await resolveApp.resolveUncertainSend({ store: replyStore, now: () => new Date() } as never, f.actor, draft.id, { outcome: "delivered", note: "Saw it in the chat." });
    expect(await one("select status from send_attempts where organization_id = $1", [f.org])).toMatchObject({ status: "reconciled" });
    expect(await one("select channel, body_text from messages where organization_id = $1 and direction = 'outbound'", [f.org])).toMatchObject({ channel: "linkedin", body_text: "Confirm me" });
  });

  it("does not hand LinkedIn attempts to the email reconciler", async () => {
    const f = await fixture();
    f.fake.messageBehavior = () => "timeout-lost";
    await send(f, "Not email");
    await age(f, 40);
    const items = await replyStore.listUnsettled(new Date(), 100);
    expect(items.filter((i) => i.send.organizationId === f.org)).toHaveLength(0);
  });

  it("pauses the account on a rate-limit refusal, keeps the text, and refuses further replies without calling LinkedIn", async () => {
    const f = await fixture();
    f.fake.messageBehavior = () => ({ refuse: "rate_limited" });
    const refused = await send(f, "Too much");
    expect(refused).toMatchObject({ status: "failed" });
    const account = await one("select limit_reached_until, status from linkedin_accounts where id = $1", [f.account]);
    expect(account.status).toBe("connected");
    expect(new Date(account.limit_reached_until).getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect(await one("select status, edited_body_text from drafts where organization_id = $1", [f.org])).toMatchObject({ status: "awaiting_review", edited_body_text: "Too much" });
    expect(await one("select status from send_attempts where organization_id = $1", [f.org])).toMatchObject({ status: "failed" });

    f.fake.messageBehavior = () => "ok";
    await expect(send(f, "Try again")).rejects.toMatchObject({ details: { code: "paused" } });
    expect(f.fake.messages).toHaveLength(0);
    const panel = await app.getLinkedInReplyPanel(f.deps, f.actor, f.threadId);
    expect(panel?.issue).toMatch(/limited this account/);
    expect(panel?.draft).toMatchObject({ status: "awaiting_review", text: "Too much" });

    // The pause ends: the open draft takes the new text and goes out.
    await sql`update linkedin_accounts set limit_reached_until = now() - interval '1 minute' where id = ${f.account}`;
    expect(await send(f, "Try again")).toMatchObject({ status: "sent" });
    expect(await count("drafts", f.org)).toBe(1);
  });

  it("disconnects the account on an auth refusal", async () => {
    const f = await fixture();
    f.fake.messageBehavior = () => ({ refuse: "auth" });
    expect(await send(f)).toMatchObject({ status: "failed" });
    expect((await one("select status from linkedin_accounts where id = $1", [f.account])).status).toBe("disconnected");
    await expect(send(f)).rejects.toMatchObject({ details: { code: "not_connected" } });
  });

  it("applies the daily message cap and the gap between replies", async () => {
    const f = await fixture();
    await sql`update linkedin_accounts set daily_message_limit = 2 where id = ${f.account}`;
    expect(await send(f, "One")).toMatchObject({ status: "sent" });
    expect(await send(f, "Two")).toMatchObject({ status: "sent" });
    await expect(send(f, "Three")).rejects.toMatchObject({ details: { code: "daily_cap" } });
    expect(f.fake.messages).toHaveLength(2);

    const g = await fixture({ gap: 30 });
    expect(await send(g, "One")).toMatchObject({ status: "sent" });
    await expect(send(g, "Two")).rejects.toMatchObject({ details: { code: "too_fast", retryAfterSeconds: expect.any(Number) } });
    expect(g.fake.messages).toHaveLength(1);

    // A refused attempt starts the gap as well, so a burst of retries does not get through.
    const h = await fixture({ gap: 30 });
    h.fake.messageBehavior = () => ({ refuse: "rejected" });
    expect(await send(h, "One")).toMatchObject({ status: "failed" });
    h.fake.messageBehavior = () => "ok";
    await expect(send(h, "One")).rejects.toMatchObject({ details: { code: "too_fast" } });
    expect(h.fake.messages).toHaveLength(0);
  });

  it("stops before the call when the account was paused after the claim", async () => {
    const f = await fixture();
    const begun = await store.begin({ organizationId: f.org, threadId: f.threadId, text: "Too late", idempotencyKey: key(), actorUserId: f.user, now: new Date() });
    if (begun.kind !== "started") throw new Error(`The claim answered ${begun.kind}.`);
    expect(await store.checkBlockers(begun.send, new Date())).toBeNull();
    await sql`update linkedin_accounts set limit_reached_until = now() + interval '1 hour' where id = ${f.account}`;
    expect(await store.checkBlockers(begun.send, new Date())).toMatchObject({ reason: "paused" });
  });

  it("refuses a person marked do not contact after the claim, before the call", async () => {
    const f = await fixture();
    await sql`insert into contact_policies (person_id, organization_id, do_not_contact, source, set_at) values (${f.personId}, ${f.org}, true, 'human', now())`;
    expect(await send(f)).toMatchObject({ status: "blocked" });
    expect(f.fake.messages).toHaveLength(0);
    expect(await one("select status from send_attempts where organization_id = $1", [f.org])).toMatchObject({ status: "failed" });
    const panel = await app.getLinkedInReplyPanel(f.deps, f.actor, f.threadId);
    expect(panel?.doNotContact).toBe(true);
  });

  it("sends a typed reply while an AI draft write holds the conversation, without a deadlock", async () => {
    // The send holds the conversation and inserts its draft, whose foreign key takes a key share on the conversation. The AI
    // writer holds the conversation and inserts its draft, whose foreign key takes a key share on the conversation. Writer
    // locks in NO KEY UPDATE let both key shares through (docs/database.md, "Lock modes").
    const f = await fixture();
    const [{ conversation_id: conversationId, version }] = await sql`
      select c.conversation_id, r.context_version as version from threads c join conversations r on r.id = c.conversation_id where c.id = ${f.threadId}`;
    let reply!: Promise<unknown>;
    let written!: Promise<unknown>;
    await sql.begin(async (tx) => {
      // The send stops on the account lock with the conversation held and its draft insert still ahead.
      await tx`select id from linkedin_accounts where id = ${f.account} for update`;
      reply = send(f, "Typed while the AI writes.");
      reply.catch(() => undefined);
      await waitForLockWaiters(sql, 1, 10_000, "%linkedin_accounts%");
      written = replyStore.insertDraft({
        organizationId: f.org,
        conversationId,
        threadId: f.threadId,
        replyForMessageId: null,
        expectedContextVersion: version,
        channel: "linkedin",
        subject: null,
        bodyText: "An AI draft.",
        provider: "fake",
        model: "fake",
        request: {},
        response: {},
      });
      written.catch(() => undefined);
      // Either the AI write finishes, or it waits on the conversation the send holds; then the send goes on.
      await Promise.race([written, waitForLockWaiters(sql, 2, 10_000)]);
    });
    await expect(reply).resolves.toMatchObject({ status: "sent" });
    await expect(written).resolves.toMatchObject({ stale: false });
    expect(f.fake.messages.map((m) => m.text)).toEqual(["Typed while the AI writes."]);
  });

  it("answers 409 when drafts_one_in_flight_uq refuses a second reply of the chat", async () => {
    const f = await fixture();
    const [{ id: draftId }] = await sql`
      insert into drafts (organization_id, conversation_id, thread_id, expected_context_version, channel, edited_body_text, status, provider)
      select organization_id, conversation_id, id, 1, 'linkedin', 'Elsewhere', 'failed', 'human' from threads where id = ${f.threadId} returning id`;
    let reply!: Promise<unknown>;
    await sql.begin(async (tx) => {
      // A writer that skips the conversation lock: the claim's check cannot see its uncommitted row, so the index refuses.
      await tx`update drafts set status = 'sending' where id = ${draftId}`;
      reply = send(f, "Second");
      reply.catch(() => undefined);
      await waitForLockWaiters(sql, 1, 10_000, "%update%drafts%");
    });
    await expect(reply).rejects.toBeInstanceOf(ConflictError);
    await expect(reply).rejects.toThrow("Another reply in this chat started sending first. Reload the chat.");
    expect(f.fake.messages).toHaveLength(0);
    expect(await count("send_attempts", f.org)).toBe(0);
  });

  it("rejects empty text and an oversized message before any claim", async () => {
    const f = await fixture();
    await expect(send(f, "   ")).rejects.toThrow(/empty/);
    await expect(send(f, "x".repeat(8001))).rejects.toThrow(/longer/);
    expect(await count("send_attempts", f.org)).toBe(0);
  });

  it("keeps organizations apart", async () => {
    const a = await fixture();
    const b = await fixture();
    // Organization B's member cannot reply or read the panel in A's chat.
    await expect(app.sendLinkedInReply(b.deps, b.actor, a.threadId, { text: "Hi", idempotencyKey: key() })).rejects.toBeInstanceOf(NotFoundError);
    expect(await app.getLinkedInReplyPanel(b.deps, b.actor, a.threadId)).toBeNull();
    expect(a.fake.messages).toHaveLength(0);
    expect(b.fake.messages).toHaveLength(0);
    const k = key();
    await send(a, "Mine", k);
    // The caller chooses the key, so B's own send with A's key goes out and does not read A's outcome.
    expect(await app.sendLinkedInReply(b.deps, b.actor, b.threadId, { text: "Mine", idempotencyKey: k })).toMatchObject({ status: "sent" });
    expect(b.fake.messages).toHaveLength(1);
  });

  it("refuses an email conversation and shows no composer for it", async () => {
    const f = await fixture();
    const [email] = await sql`
      insert into threads (organization_id, conversation_id, channel, account_ref, provider_thread_id)
      select organization_id, conversation_id, 'email', 'me@corp.test', 'thread-x' from threads where id = ${f.threadId} returning id`;
    await expect(app.sendLinkedInReply(f.deps, f.actor, email.id, { text: "Hi", idempotencyKey: key() })).rejects.toBeInstanceOf(ConflictError);
    expect(await app.getLinkedInReplyPanel(f.deps, f.actor, email.id)).toBeNull();
    expect(f.fake.messages).toHaveLength(0);
  });

  it("counts unread LinkedIn replies and drops the count when the thread is opened", async () => {
    const f = await fixture();
    expect(await unread.counts(f.org)).toEqual({ total: 1, linkedin: 1, email: 0 });
    await send(f);
    expect(await unread.counts(f.org)).toMatchObject({ linkedin: 1 });
    await inboxApp.markThreadRead({ store: (await import("../drizzle-inbox-store")).drizzleInboxStore, now: () => new Date() }, f.actor, f.threadId);
    expect(await unread.counts(f.org)).toEqual({ total: 0, linkedin: 0, email: 0 });
  });

  it("shows the reply in the thread", async () => {
    const f = await fixture();
    await send(f, "In the thread");
    const thread = await inboxApp.getThread({ store: (await import("../drizzle-inbox-store")).drizzleInboxStore, now: () => new Date() }, f.actor, f.threadId);
    expect(thread.messages.filter((m) => m.direction === "outbound").map((m) => m.bodyText)).toContain("In the thread");
  });
  describe("a vendor that runs the send later", () => {
    async function submitted() {
      const f = await fixture();
      f.fake.asyncMode = true;
      const result = await send(f);
      return { f, result };
    }
    const attempt = (f: Fx) => one("select status, provider_operation_id, provider_operation_account from send_attempts where organization_id = $1", [f.org]);
    const draft = (f: Fx) => one("select status, error from drafts where organization_id = $1", [f.org]);

    it("answers in progress and holds the chat until the vendor finishes, and the panel knows to wait", async () => {
      const { f, result } = await submitted();
      expect(result).toMatchObject({ status: "in_progress", replayed: false });
      expect(f.fake.messages).toHaveLength(0);
      expect(await attempt(f)).toMatchObject({ status: "sending", provider_operation_id: expect.any(String), provider_operation_account: "acct-" + f.tag });
      expect((await store.panel(f.org, f.threadId, new Date()))?.draft).toMatchObject({ status: "sending", awaitingVendor: true });
      await expect(send(f, "Another")).rejects.toBeInstanceOf(ConflictError);
      // The vendor still runs it, so the search for lost sends leaves it alone.
      const unsettled = await store.listUnsettled(new Date(Date.now() + 60_000), 10_000);
      expect(unsettled.filter((item) => item.send.organizationId === f.org)).toEqual([]);

      await f.fake.finishOperations();
      await app.reconcileLinkedInReplies(f.deps);
      expect((await attempt(f)).status).toBe("sent");
      expect((await draft(f)).status).toBe("sent");
      expect(f.fake.messages).toHaveLength(1);
    });

    it("answers a repeat of the key as still running", async () => {
      const f = await fixture();
      f.fake.asyncMode = true;
      const k = key();
      await send(f, "Hello", k);
      expect(await send(f, "Hello", k)).toMatchObject({ status: "in_progress", replayed: true });
      expect(f.fake.openOperations.size).toBe(1);
    });

    it("waits on a failed read, and never reads it as a refusal", async () => {
      const { f } = await submitted();
      const { LinkedInGatewayError } = await import("@/contexts/outreach/linkedin/application/linkedin-ports");
      f.fake.progressOutage = new LinkedInGatewayError("Slow down.", "definite", "rate_limited");
      await age(f, 90);
      await app.reconcileLinkedInReplies(f.deps);
      expect((await attempt(f)).status).toBe("sending");
      expect((await draft(f)).status).toBe("sending");
      expect(f.fake.cancelled).toHaveLength(0);
    });

    it("puts the draft back for review on a refusal, as a live send does", async () => {
      const { f } = await submitted();
      f.fake.messageBehavior = () => ({ refuse: "not_first_degree" });
      await f.fake.finishOperations();
      await app.reconcileLinkedInReplies(f.deps);
      expect((await attempt(f)).status).toBe("failed");
      expect((await draft(f)).status).toBe("awaiting_review");
    });

    it("leaves a person to decide after the time limit, once the cancel is confirmed", async () => {
      const { f } = await submitted();
      await age(f, 60);
      f.fake.cancelAnswer = () => {
        throw new Error("no answer");
      };
      await app.reconcileLinkedInReplies(f.deps);
      expect((await attempt(f)).status).toBe("sending");
      f.fake.cancelAnswer = () => "cancelled";
      await app.reconcileLinkedInReplies(f.deps);
      expect((await attempt(f)).status).toBe("delivery_uncertain");
      expect((await draft(f)).status).toBe("delivery_uncertain");
    });

    it("stops a send held for working hours, pauses the account, and gives the draft back", async () => {
      const { f } = await submitted();
      f.fake.holdOperations();
      await app.reconcileLinkedInReplies(f.deps);
      expect((await attempt(f)).status).toBe("failed");
      expect((await draft(f)).status).toBe("awaiting_review");
      expect((await one("select limit_reached_until from linkedin_accounts where id = $1", [f.account])).limit_reached_until).not.toBeNull();
    });

    it("leaves a person to decide when the send was running as it was stopped", async () => {
      const { f } = await submitted();
      f.fake.startOperations();
      await sql`insert into contact_policies (person_id, organization_id, do_not_contact, reason, source, set_at) values (${f.personId}, ${f.org}, true, 'asked', 'human', now())`;
      await app.reconcileLinkedInReplies(f.deps);
      expect((await attempt(f)).status).toBe("delivery_uncertain");
      expect((await draft(f)).status).toBe("delivery_uncertain");
    });

    it("does not hold the chat for good when a vendor says too late and still running", async () => {
      const { f } = await submitted();
      f.fake.cancelAnswer = () => "already_finished";
      await age(f, 120);
      await app.reconcileLinkedInReplies(f.deps);
      expect((await attempt(f)).status).toBe("sending");
      await age(f, 24 * 60);
      await app.reconcileLinkedInReplies(f.deps);
      expect((await attempt(f)).status).toBe("delivery_uncertain");
    });

    it("does not let one failing reply stop the reconcile every vendor needs", async () => {
      const stuck = await submitted();
      await stuck.f.fake.finishOperations();
      const plain = await fixture();
      plain.fake.messageBehavior = () => "timeout-after-accept";
      await send(plain);
      await age(plain, 15);
      const finder = plain.deps.sender;
      const throwing = {
        ...store,
        listSubmitted: async () => [{ send: { ...(await store.listSubmitted(25))[0].send }, startedAt: new Date() }],
        markSent: async (send: Parameters<typeof store.markSent>[0], ...rest: [Parameters<typeof store.markSent>[1], Date, string?]) => {
          if (rest[2] === undefined) throw new Error("boom");
          return store.markSent(send, ...rest);
        },
      };
      const sender = { ...finder, progress: async () => ({ state: "finished" as const, messageId: "m" }) };
      const report = await app.reconcileLinkedInReplies({ store: throwing, sender, now: () => new Date() });
      expect(report.found).toBeGreaterThanOrEqual(1);
      expect((await attempt(plain)).status).toBe("reconciled");
    });

    it("stops reading a vendor at its share of the tick", async () => {
      const { f } = await submitted();
      await f.fake.finishOperations();
      await app.reconcileLinkedInReplies(f.deps, 25, Date.now() - 1);
      expect((await attempt(f)).status).toBe("sending");
    });

    it("stops a send to someone just marked do not contact", async () => {
      const { f } = await submitted();
      await sql`insert into contact_policies (person_id, organization_id, do_not_contact, reason, source, set_at) values (${f.personId}, ${f.org}, true, 'asked', 'human', now())`;
      await app.reconcileLinkedInReplies(f.deps);
      expect(f.fake.cancelled).toHaveLength(1);
      expect((await attempt(f)).status).toBe("failed");
    });

    it("turns uncertain after a day of failed reads", async () => {
      const { f } = await submitted();
      const { LinkedInGatewayError } = await import("@/contexts/outreach/linkedin/application/linkedin-ports");
      f.fake.progressOutage = new LinkedInGatewayError("Gone.", "unknown", "unavailable");
      await age(f, 24 * 60);
      await app.reconcileLinkedInReplies(f.deps);
      expect((await attempt(f)).status).toBe("delivery_uncertain");
    });
  });

  describe("attempt status guard", () => {
    async function claimed(f: Fx) {
      const r = await store.begin({ organizationId: f.org, threadId: f.threadId, text: "Guard me", idempotencyKey: key(), actorUserId: f.user, now: new Date() });
      if (r.kind !== "started") throw new Error("claim did not start");
      return r.send;
    }
    const state = async (f: Fx) => ({
      attempt: (await one("select status from send_attempts where organization_id = $1", [f.org])).status,
      draft: (await one("select status from drafts where organization_id = $1", [f.org])).status,
    });

    it("keeps a sent attempt sent when a late markFailed or markUncertain arrives", async () => {
      const f = await fixture();
      const ctx = await claimed(f);
      await store.markSent(ctx, { providerMessageId: "p1" }, new Date());
      await store.markFailed(ctx, "late failure");
      await store.markUncertain(ctx, "late timeout");
      expect(await state(f)).toEqual({ attempt: "sent", draft: "sent" });
      expect(await one("select error from send_attempts where organization_id = $1", [f.org])).toMatchObject({ error: null });
      expect(await count("messages", f.org, "direction = 'outbound'")).toBe(1);
    });

    it("keeps a reconciled attempt reconciled", async () => {
      const f = await fixture();
      const ctx = await claimed(f);
      await store.markUncertain(ctx, "timeout");
      await store.markSent(ctx, { providerMessageId: "p2" }, new Date(), "found in the chat");
      await store.markFailed(ctx, "late failure");
      await store.markUncertain(ctx, "late timeout");
      expect(await state(f)).toEqual({ attempt: "reconciled", draft: "sent" });
    });

    it("lets delivery_uncertain stay or settle, but a late definite failure or a late success of the call changes nothing", async () => {
      const f = await fixture();
      const ctx = await claimed(f);
      await store.markUncertain(ctx, "timeout");
      await store.markFailed(ctx, "late failure");
      await store.markUncertain(ctx, "again");
      // The worker's own success writes sent only from sending. Reconcile or a person settles an uncertain send.
      await store.markSent(ctx, { providerMessageId: "late" }, new Date());
      expect(await state(f)).toEqual({ attempt: "delivery_uncertain", draft: "delivery_uncertain" });
      expect(await count("messages", f.org, "direction = 'outbound'")).toBe(0);
    });

    it("keeps a failed attempt failed: a late markSent or markUncertain changes nothing", async () => {
      const f = await fixture();
      const ctx = await claimed(f);
      await store.markFailed(ctx, "refused");
      await store.markUncertain(ctx, "late timeout");
      await store.markSent(ctx, { providerMessageId: "p3" }, new Date());
      expect(await state(f)).toEqual({ attempt: "failed", draft: "awaiting_review" });
      expect(await count("messages", f.org, "direction = 'outbound'")).toBe(0);
    });

    it("settles concurrent markSent and markFailed to exactly one final state", async () => {
      const f = await fixture();
      const ctx = await claimed(f);
      await Promise.all([store.markSent(ctx, { providerMessageId: "p4" }, new Date()), store.markFailed(ctx, "race"), store.markUncertain(ctx, "race")]);
      const { attempt, draft } = await state(f);
      expect(["sent", "failed", "delivery_uncertain"]).toContain(attempt);
      // The draft follows the attempt, whichever write won.
      expect(draft).toBe(attempt === "sent" ? "sent" : attempt === "failed" ? "awaiting_review" : "delivery_uncertain");
      expect(await count("messages", f.org, "direction = 'outbound'")).toBe(attempt === "sent" ? 1 : 0);
    });
  });

  describe("agent sends", () => {
    /** Agent sending on, a send token for the fixture's person, and optionally a campaign message that reached the lead. */
    async function agentFixture(opts: { reached: boolean }) {
      const f = await fixture();
      await sql`insert into channel_settings (organization_id, channel, values) values (${f.org}, 'mcp', ${sql.json({ enabled: true, agentSendMode: "replies", agentSendEpoch: 0 })})`;
      const [{ id: tokenId }] = await sql`
        insert into mcp_tokens (organization_id, user_id, kind, name, token_hash, token_hint, scopes)
        values (${f.org}, ${f.user}, 'pat', 'Agent laptop', ${"hash-" + f.tag}, 'abcd', ${["mcp:read", "mcp:write", "mcp:send"]}) returning id`;
      if (opts.reached) {
        const [{ id: campaign }] = await sql`insert into campaigns (organization_id, channel, name, status, steps) values (${f.org}, 'linkedin', 'c', 'active', ${sql.json([])}) returning id`;
        const [{ id: enrollment }] = await sql`insert into campaign_enrollments (organization_id, campaign_id, person_id, channel) values (${f.org}, ${campaign}, ${f.personId}, 'linkedin') returning id`;
        await sql`insert into sends (organization_id, enrollment_id, step_number, channel, status, linkedin_account_id, body, sent_at) values (${f.org}, ${enrollment}, 1, 'linkedin', 'sent', ${f.account}, 'Hi Ada', now() - interval '1 day')`;
      }
      const agent: Actor = { ...f.actor, via: { kind: "agent", tokenId: tokenId as string, tokenName: "Agent laptop", clientName: "claude-code" } };
      const created = await resolveApp.createManualDraft({ store: replyStore } as never, agent, f.threadId, { subject: null, bodyText: "Here is the deck.", channel: "linkedin" });
      return { ...f, agent, tokenId: tokenId as string, draft: created };
    }

    it("sends the saved draft as it stands, at its revision, and records the token", async () => {
      const f = await agentFixture({ reached: true });
      const result = await app.sendLinkedInReply(f.deps, f.agent, f.threadId, { text: "ignored", draftId: f.draft.draftId, revision: f.draft.revision, idempotencyKey: key() });
      expect(result.status).toBe("sent");
      expect(f.fake.messages.map((m) => m.text)).toEqual(["Here is the deck."]);
      expect(await one("select revision, status, written_via_token_id from drafts where id = $1", [f.draft.draftId])).toMatchObject({ revision: f.draft.revision, status: "sent", written_via_token_id: f.tokenId });
      expect(await one("select origin, mcp_token_id, client_name from send_attempts where draft_id = $1", [f.draft.draftId])).toEqual({ origin: "agent", mcp_token_id: f.tokenId, client_name: "claude-code" });
      expect((await one("select meta from events where organization_id = $1 and event_type = 'draft.sent'", [f.org])).meta).toMatchObject({ via: { tokenName: "Agent laptop" } });
    });

    it("checks a retried draft against when it was written, not when the last attempt failed", async () => {
      const f = await agentFixture({ reached: true });
      const sendDraft = () => app.sendLinkedInReply(f.deps, f.agent, f.threadId, { text: "ignored", draftId: f.draft.draftId, revision: f.draft.revision, idempotencyKey: key() });
      f.fake.messageBehavior = () => ({ refuse: "rejected" });
      expect((await sendDraft()).status).toBe("failed");
      f.fake.messageBehavior = () => "ok";
      expect((await sendDraft()).status).toBe("sent");
      const attempts = await sql`select request->>'draftWrittenAt' as written from send_attempts where draft_id = ${f.draft.draftId} order by created_at`;
      expect(attempts).toHaveLength(2);
      expect(attempts[1].written).toBe(attempts[0].written);
    });

    it("refuses a key that already sent another draft of the conversation", async () => {
      const f = await agentFixture({ reached: true });
      const k = key();
      expect((await app.sendLinkedInReply(f.deps, f.agent, f.threadId, { text: "ignored", draftId: f.draft.draftId, revision: f.draft.revision, idempotencyKey: k })).status).toBe("sent");
      const other = await resolveApp.createManualDraft({ store: replyStore } as never, f.agent, f.threadId, { subject: null, bodyText: "A second one.", channel: "linkedin" });
      await expect(app.sendLinkedInReply(f.deps, f.agent, f.threadId, { text: "ignored", draftId: other.draftId, revision: other.revision, idempotencyKey: k })).rejects.toThrow("another draft");
    });

    it("refuses an agent send without a draft, with another conversation's draft, or to a stranger", async () => {
      const f = await agentFixture({ reached: true });
      await expect(app.sendLinkedInReply(f.deps, f.agent, f.threadId, { idempotencyKey: key() })).rejects.toThrow(/saved draft/);
      const other = await agentFixture({ reached: true });
      await expect(app.sendLinkedInReply(f.deps, f.agent, f.threadId, { draftId: other.draft.draftId, revision: 1, idempotencyKey: key() })).rejects.toBeInstanceOf(NotFoundError);

      const stranger = await agentFixture({ reached: false });
      await expect(app.sendLinkedInReply(stranger.deps, stranger.agent, stranger.threadId, { draftId: stranger.draft.draftId, revision: stranger.draft.revision, idempotencyKey: key() })).rejects.toMatchObject({
        details: { code: "agent_unverified_recipient" },
      });
      expect(stranger.fake.messages).toEqual([]);
    });

    it("ignores the mailbox limit on LinkedIn, and waits a day after an agent's email in the same reply handling", async () => {
      const f = await agentFixture({ reached: true });
      await sql`update channel_settings set values = values || ${sql.json({ agentReplyCaps: { org: 100, user: 50, mailbox: 0 } })} where organization_id = ${f.org} and channel = 'mcp'`;
      const [{ conversation_id: conversationId }] = await sql`select conversation_id from threads where id = ${f.threadId}`;
      const [{ id: email }] = await sql`insert into threads (organization_id, conversation_id, channel, account_ref, provider_thread_id) values (${f.org}, ${conversationId}, 'email', ${"sdr-" + f.tag + "@corp.test"}, ${"thread-" + f.tag}) returning id`;
      const [{ id: emailDraft }] = await sql`insert into drafts (organization_id, conversation_id, thread_id, expected_context_version, channel, edited_body_text, status) values (${f.org}, ${conversationId}, ${email}, 1, 'email', 'Earlier', 'sent') returning id`;
      const attempt = (createdAt: string) => sql`
        insert into send_attempts (organization_id, draft_id, idempotency_key, status, actor_user_id, origin, mcp_token_id, provider, account_ref, request, created_at)
        values (${f.org}, ${emailDraft}, ${key()}, 'sent', ${f.user}, 'agent', ${f.tokenId}, 'mailbox', ${"sdr-" + f.tag + "@corp.test"}, ${sql.json({})}, ${createdAt}::timestamptz)`;
      await attempt(new Date(Date.now() - 3_600_000).toISOString());
      await expect(app.sendLinkedInReply(f.deps, f.agent, f.threadId, { draftId: f.draft.draftId, revision: f.draft.revision, idempotencyKey: key() })).rejects.toMatchObject({ details: { code: "agent_reply_gap" } });

      await sql`update send_attempts set created_at = now() - interval '25 hours' where draft_id = ${emailDraft}`;
      const sent = await app.sendLinkedInReply(f.deps, f.agent, f.threadId, { draftId: f.draft.draftId, revision: f.draft.revision, idempotencyKey: key() });
      expect(sent.status).toBe("sent");
    });

    it("refuses a stranger's DM on an account with campaign history", async () => {
      const f = await agentFixture({ reached: false });
      const [{ id: someone }] = await sql`insert into people (organization_id, full_name) values (${f.org}, 'Campaign Lead') returning id`;
      const [{ id: campaign }] = await sql`insert into campaigns (organization_id, channel, name, status, steps) values (${f.org}, 'linkedin', 'c', 'active', ${sql.json([])}) returning id`;
      const [{ id: enrollment }] = await sql`insert into campaign_enrollments (organization_id, campaign_id, person_id, channel) values (${f.org}, ${campaign}, ${someone}, 'linkedin') returning id`;
      await sql`insert into sends (organization_id, enrollment_id, step_number, channel, status, linkedin_account_id, body, sent_at) values (${f.org}, ${enrollment}, 1, 'linkedin', 'sent', ${f.account}, 'Hi', now() - interval '1 day')`;
      await expect(app.sendLinkedInReply(f.deps, f.agent, f.threadId, { draftId: f.draft.draftId, revision: f.draft.revision, idempotencyKey: key() })).rejects.toMatchObject({ details: { code: "agent_unverified_recipient" } });
    });

    it("marks a typed agent draft manual with the agent named, until a person's text replaces it", async () => {
      const f = await agentFixture({ reached: true });
      expect((await app.getLinkedInReplyPanel(f.deps, f.actor, f.threadId))?.draft).toMatchObject({ source: "manual", writtenVia: "Agent laptop" });
      expect((await send(f, "My own words.")).status).toBe("sent");
      expect(await one("select edited_body_text, written_via_token_id from drafts where id = $1", [f.draft.draftId])).toEqual({ edited_body_text: "My own words.", written_via_token_id: null });
    });

    it("refuses an empty saved draft", async () => {
      const f = await agentFixture({ reached: true });
      await sql`update drafts set edited_body_text = '   ' where id = ${f.draft.draftId}`;
      await expect(app.sendLinkedInReply(f.deps, f.agent, f.threadId, { draftId: f.draft.draftId, revision: f.draft.revision, idempotencyKey: key() })).rejects.toThrow(/cannot be empty/);
    });
  });
});
