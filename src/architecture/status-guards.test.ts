import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { productFiles, tableCatalog } from "./db-statements";
import { unguardedStatusWrites, type StatusRule } from "./status-writes";

/**
 * Tables whose status moves by a transition table in a domain module. Every update or upsert that sets the status names
 * the statuses it moves from in its own WHERE clause, so a late or concurrent writer changes nothing.
 */
const GUARDED: StatusRule[] = [
  { table: "drafts", helpers: ["draftCanBecome", "draftIn"] },
  { table: "sends", helpers: ["canSend", "ownClaim", "readAttempt", "reclaimGuard"] },
  { table: "sendAttempts", helpers: [] },
  { table: "campaignEnrollments", helpers: [] },
  { table: "campaigns", helpers: ["checkedStatusChange"] },
  { table: "followUpRuns", helpers: ["runMayBecome"] },
  { table: "followUpStepRuns", helpers: ["stepMayBecome", "heldStep"] },
  { table: "mailboxes", helpers: [] },
  { table: "replyTypePicks", helpers: ["pickMayBecome"] },
];

const SRC = path.resolve(__dirname, "..");
const { names } = tableCatalog();
const files = productFiles();

describe("status guards", () => {
  it.each(GUARDED)("every write of $table.status names the statuses it moves from", (rule) => {
    const unguarded = files.flatMap((file) => unguardedStatusWrites(file, readFileSync(path.join(SRC, file), "utf8"), names, rule).map((s) => `src/${file}:${s.line}`));
    expect(unguarded, `Filter the written row on its status: ${[...rule.helpers.map((h) => `${h}(…)`), `inArray(${rule.table}.status, …)`].join(" or ")} in the WHERE clause.`).toEqual([]);
  });
});

describe("status guard scan", () => {
  const unguarded = (table: string, text: string) => unguardedStatusWrites("sample.ts", text, names, GUARDED.find((r) => r.table === table)!).map((s) => s.line);
  const steps = (text: string) => unguarded("followUpStepRuns", text);
  const drafts = (text: string) => unguarded("drafts", text);

  it("reads the guard of a raw update from its own row", () => {
    expect(steps("db.execute(sql`with pick as (select id from x) update ${followUpStepRuns} u set status = 'drafting' from pick where ${u.id} = pick.id and ${r.status} = 'active'`);")).toEqual([1]);
    expect(steps("db.execute(sql`with pick as (select id from x) update ${followUpStepRuns} u set status = 'drafting' from pick where ${u.id} = pick.id and ${u.status} in ${sqlValues(CLAIMABLE)}`);")).toEqual([]);
    expect(steps("db.execute(sql`update follow_up_step_runs set status = 'failed' where id in (select id from follow_up_step_runs where status = 'drafting')`);")).toEqual([1]);
    expect(steps("db.execute(sql`update follow_up_step_runs set status = 'failed' where status = 'drafting'`);")).toEqual([]);
  });

  it("does not take the written status for a guard, whatever the alias, column order or interpolation", () => {
    expect(drafts("db.execute(sql`update drafts set status = 'sent' where id = ${id}`);")).toEqual([1]);
    expect(drafts("db.execute(sql`update drafts d set error = null, status = 'sent' where d.id = ${id}`);")).toEqual([1]);
    expect(drafts("db.execute(sql`update ${drafts} set status = 'sent' where id = ${id}`);")).toEqual([1]);
    expect(drafts("db.execute(sql`update drafts set status = 'sent'`);")).toEqual([1]);
    expect(drafts("db.execute(sql`with moved as (update drafts set status = 'sent' where id = ${id} returning id) select * from moved where status = 'sending'`);")).toEqual([1]);
    expect(drafts("db.execute(sql`update drafts d set status = 'sent' where d.id = ${id} and d.status in ${sqlValues(FROM)}`);")).toEqual([]);
    expect(unguarded("sends", "db.execute(sql`update sends x set status = 'sent' where x.id = ${id}`);")).toEqual([1]);
    expect(unguarded("campaignEnrollments", "db.execute(sql`update campaign_enrollments e set status = 'ended' from sends s where s.enrollment_id = e.id and s.status = 'failed'`);")).toEqual([1]);
  });

  it("follows a Drizzle update through an alias, a value variable, a spread and a subquery", () => {
    expect(drafts('db.update(drafts).set({ status: "sent" }).where(eq(drafts.id, id));')).toEqual([1]);
    expect(drafts('const d = drafts;\ndb.update(d).set({ status: "sent" }).where(eq(d.id, id));')).toEqual([2]);
    expect(drafts('db.update(schema.drafts).set({ status: "sent" }).where(eq(schema.drafts.id, id));')).toEqual([1]);
    expect(drafts('const values = { status: "sent" };\ndb.update(drafts).set(values).where(eq(drafts.id, id));')).toEqual([2]);
    expect(drafts("const save = (values: Values) => db.update(drafts).set(values).where(eq(drafts.id, id));")).toEqual([1]);
    expect(drafts('const DONE = { status: "sent" };\ndb.update(drafts).set({ ...DONE, error: null }).where(eq(drafts.id, id));')).toEqual([2]);
    expect(drafts('db.update(drafts).set({ status: "sent" }).where(or(eq(drafts.id, id), eq(drafts.status, "sending")));')).toEqual([1]);
    expect(steps('tx.update(followUpStepRuns).set({ status: "cancelled" }).where(inArray(followUpStepRuns.id, tx.select({ id: followUpStepRuns.id }).from(followUpStepRuns).where(eq(followUpStepRuns.status, "scheduled"))));')).toEqual([1]);
    expect(steps('tx.update(followUpStepRuns).set({ status: "cancelled" }).where(and(eq(followUpStepRuns.runId, id), eq(followUpRuns.status, "active")));')).toEqual([1]);
    expect(steps('tx.update(followUpStepRuns).set({ status: "cancelled" }).where(and(eq(followUpStepRuns.id, id), stepMayBecome("cancelled")));')).toEqual([]);
    expect(drafts("db.update(drafts).set({ error: null }).where(eq(drafts.id, id));")).toEqual([]);
  });

  it("asks an upsert for the same guard", () => {
    expect(drafts('db.insert(drafts).values(row).onConflictDoUpdate({ target: drafts.id, set: { status: "sent" } });')).toEqual([1]);
    expect(drafts('db.insert(drafts).values(row).onConflictDoUpdate({ target: drafts.id, set: { status: "sent" }, setWhere: eq(drafts.status, "sending") });')).toEqual([]);
    expect(unguarded("sends", "db.execute(sql`insert into sends (id) values (1) on conflict (id) do update set status = 'sending' where sends.attempt < 3`);")).toEqual([1]);
    expect(unguarded("sends", "db.execute(sql`insert into sends (id) values (1) on conflict (id) do update set status = 'sending' where ${reclaimGuard}`);")).toEqual([]);
  });
});
