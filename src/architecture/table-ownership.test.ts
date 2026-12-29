import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { layerOf, sourceFiles } from "./context-layers";
import { dbStatements, tableCatalog } from "./db-statements";

/**
 * Table ownership. Each table belongs to the context whose `infrastructure/schema.ts` declares it, and only that
 * context writes it. A context may read the tables of lower layers in a join; it reads a higher layer's tables only
 * through that context's read model, or from `src/read-models`, which reads any context's tables and writes none. The two lists below hold what the code did when the rule arrived. They may only
 * shrink: an entry that no longer matches fails the suite, so remove it when you fix the code behind it.
 */

/**
 * Source files that write a table another owner declares, with those tables. Shrink only. `sqlName(...)` names a write
 * whose table the scan cannot read from the text.
 */
const FOREIGN_WRITES: Record<string, string[]> = {
  // The fake provider's seed route, which answers only in a test build. Its rows stand in for what sign-up and a real LinkedIn connect write.
  "src/app/api/webhooks/dev-fakes/route.ts": ["accounts", "linkedinAccounts", "members", "users"],
  // The retention job, whose tables RETENTION_TABLES lists with reasons.
  "src/platform/jobs/prune.ts": ["sqlName(table)"],
};

/** Tables of other owners that the retention job deletes old rows from, and why each may go. Platform holds the one schedule and budget for them. */
const RETENTION_TABLES: Record<string, string> = {
  inbound_events: "Done, skipped and failed webhook events past their window; nothing reads them once handled.",
  ai_jobs: "Succeeded AI jobs past their window; the draft or pick they wrote stays.",
  mcp_tool_calls: "The agent call log, kept for the window an operator sets.",
  mcp_agent_usage: "Daily agent counters; limits read today's row only.",
  mia_runs: "Finished Mia runs. Their input and checkpoint are already empty.",
  mia_suggestions: "Suggestions a person already decided. What they accepted lives in Brain.",
  mia_usage_daily: "Daily Mia token counters; limits read today's row only.",
  mia_messages: "Chat messages past their window. A chat keeps its newer turns.",
  mia_threads: "Chats with no message left, once their window passed.",
  sessions: "Sessions past expiry.",
  verifications: "Verification tokens past expiry.",
  oauth_refresh_tokens: "Refresh tokens past expiry.",
  oauth_client_assertions: "Replay records of assertions past expiry.",
};

/**
 * Source files that read the tables of their own layer or a higher one, by schema import or in a raw `sql` template, with those tables.
 * `platform` sits below every context. Shrink only.
 */
const UPWARD_READS: Record<string, string[]> = {
  "src/contexts/identity/infrastructure/session.ts": ["members", "organizations"],
  "src/contexts/identity/infrastructure/signup-facts.ts": ["invitations", "members", "organizations"],
  "src/contexts/outreach/infrastructure/drizzle-enrollment-restore.ts": ["conversations", "messages", "threads"],
  "src/contexts/outreach/linkedin/infrastructure/linkedin-account-state.ts": ["drafts", "sendAttempts"],
  "src/contexts/outreach/infrastructure/inbox-thread-lookup.ts": ["conversations", "threads"],
  "src/contexts/tenancy/infrastructure/drizzle-onboarding-store.ts": ["linkedinAccounts", "mailboxes", "people"],
  "src/platform/db/columns.ts": ["organizations"],
  // Retention keeps the newest turns of a chat, so its delete looks at the chat's other messages.
  "src/platform/jobs/prune.ts": ["miaMessages"],
};

/**
 * Database views, the one way a context publishes a read to the layers below it, for a rule those layers must run inside
 * their own statements. A view reads tables the scans above cannot see, so each one names its owner and every file outside
 * the owner that reads it, and the test below fails on anything else.
 */
const PUBLISHED_VIEWS: Record<string, { owner: string; readers: string[] }> = {
  stop_review_open_messages: { owner: "conversations", readers: [] },
  stop_review_open_people: { owner: "conversations", readers: ["src/contexts/outreach/infrastructure/stop-review-gate.ts"] },
};

const ROOT = path.resolve(__dirname, "../..");
const SRC = path.join(ROOT, "src");

/** `src/read-models`: reads across contexts, and no writes. Every table has another owner, so any write it makes is foreign. */
const READ_MODELS = "read-models";

/** The owner a source file writes as: its context, `platform`, which sits below every context, or `read-models`, which owns no table. */
const ownerOf = (file: string) => {
  const [tier, context] = path.relative(SRC, file).split(path.sep);
  return tier === "contexts" ? context : tier;
};

/**
 * The owner of every table declared under src/contexts and src/platform, read from the declarations, so a new context is
 * covered the day it declares a table. By Drizzle binding (`people`) and by SQL name (`people`, `campaign_enrollments`), and the binding of each SQL name. */
function owners(): { byBinding: Map<string, string>; bySqlName: Map<string, string>; bindingOf: Map<string, string> } {
  const byBinding = new Map<string, string>();
  const bySqlName = new Map<string, string>();
  const bindingOf = new Map<string, string>();
  for (const file of ["contexts", "platform"].flatMap((tier) => sourceFiles(path.join(SRC, tier)))) {
    for (const m of readFileSync(file, "utf8").matchAll(/export const (\w+) = pgTable\(\s*"(\w+)"/g)) {
      byBinding.set(m[1], ownerOf(file));
      bySqlName.set(m[2], ownerOf(file));
      bindingOf.set(m[2], m[1]);
    }
  }
  return { byBinding, bySqlName, bindingOf };
}

const tableNames = tableCatalog().names;

/** A table named through `sqlName(…)` or `sql.raw(…)`, which the statement scan leaves out. */
const NAMED_WRITE = /\b(?:insert\s+into|update|delete\s+from)\s+\$\{\s*(sqlName|sql\.raw)\(\s*([^)]*?)\s*\)\s*\}/gi;

/** Tables of other contexts that `source` inserts into, updates or deletes from, by Drizzle call or raw SQL. */
export function foreignWrites(own: string, source: string, table: ReturnType<typeof owners>): string[] {
  const written = dbStatements("source.tsx", source, tableNames).filter((s) => s.kind !== "select").map((s) => s.target.binding);
  const named = [...source.matchAll(NAMED_WRITE)].map(([, call, argument]) => {
    const literal = /^["'`](\w+)["'`]$/.exec(argument);
    // Anything but a literal cannot be read from the text, so it counts as a write of its own.
    return literal ? (table.bindingOf.get(literal[1]) ?? literal[1]) : `${call}(${argument})`;
  });
  return [...new Set([...written, ...named])].filter((name) => (table.byBinding.get(name) ?? (name.includes("(") ? null : own)) !== own).sort();
}

/**
 * Tables of the same or a higher layer that `source` reads: imported from any schema module (the barrel, a relative `./schema`, or a
 * context's schema), or named after `from` or `join` in a query, through whatever alias, namespace or nested template.
 */
export function upwardReads(own: string, source: string, table: ReturnType<typeof owners>): string[] {
  // Read models sit above every context to join their tables for one screen, so any read is in reach.
  if (own === READ_MODELS) return [];
  const lists = [...source.matchAll(/import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["'][^"']*schema["']/g)].map((m) => m[1]);
  const imported = lists.flatMap((list) => list.split(",")).map((n) => n.trim().replace(/^type\s+/, "").split(" as ")[0]).filter(Boolean);
  const read = dbStatements("source.tsx", source, tableNames).flatMap((s) => (s.kind === "select" ? s.tables : s.tables.filter((use) => use.binding !== s.target.binding))).map((use) => use.binding);
  return [...new Set([...imported, ...read].filter((n) => {
    const owner = table.byBinding.get(n);
    return owner !== undefined && owner !== own && owner !== "platform" && layerOf(owner) >= layerOf(own);
  }))].sort();
}

/** `{ file: tables }` over the source files of these tiers, files with no finding left out. `app` owns no table, so any write of its own is foreign. */
function scan(find: (own: string, source: string, table: ReturnType<typeof owners>) => string[], tiers = ["contexts", "platform", READ_MODELS]): Record<string, string[]> {
  const table = owners();
  const out: Record<string, string[]> = {};
  for (const file of tiers.flatMap((tier) => sourceFiles(path.join(SRC, tier)))) {
    const own = ownerOf(file);
    const hits = find(own, readFileSync(file, "utf8"), table);
    if (hits.length > 0) out[path.relative(ROOT, file).split(path.sep).join("/")] = hits;
  }
  return out;
}

describe("table ownership", () => {
  it("finds the owner of every table the migrations create", () => {
    const snapshots = readdirSync(path.join(ROOT, "drizzle/meta")).filter((name) => name.endsWith("_snapshot.json")).sort();
    const latest = JSON.parse(readFileSync(path.join(ROOT, "drizzle/meta", snapshots[snapshots.length - 1]), "utf8")) as { tables: Record<string, { name: string }> };
    expect([...owners().bySqlName.keys()].sort()).toEqual(Object.values(latest.tables).map((t) => t.name).sort());
  });

  it("writes another context's tables only where the shrink-only list allows it", () => {
    expect(scan(foreignWrites, ["contexts", "platform", READ_MODELS, "app", "composition", "shared", "components"]), "Only the context that declares a table writes it. Call its use case or a published writer, or bind a port in src/composition.").toEqual(FOREIGN_WRITES);
  });

  it("lists every foreign table of the retention job, with its reason", () => {
    const table = owners();
    const prune = readFileSync(path.join(SRC, "platform/jobs/prune.ts"), "utf8");
    const tables = [...prune.matchAll(/\["(\w+)", sql`/g)].map((m) => m[1].replace(/^inbound_events_\w+$/, "inbound_events"));
    expect(tables.length).toBeGreaterThan(0);
    const foreign = [...new Set(tables.filter((name) => table.bySqlName.get(name) !== "platform"))].sort();
    expect(foreign, "The retention job deletes from another context's table. Add it to RETENTION_TABLES with the reason, or drop an entry the job no longer uses.").toEqual(Object.keys(RETENTION_TABLES).sort());
  });

  it("reads the tables of its own layer or a higher one only where the shrink-only list allows it", () => {
    expect(scan(upwardReads), "Read a table of your own layer or a higher one through that context's read model, a port, or src/read-models.").toEqual(UPWARD_READS);
  });

  it("lists every database view, and reads one outside its owner only where the list allows it", () => {
    const baseline = readFileSync(path.join(ROOT, "drizzle/0000_baseline.sql"), "utf8");
    expect([...baseline.matchAll(/CREATE VIEW public\.(\w+)/g)].map((m) => m[1]).sort(), "Add the view to PUBLISHED_VIEWS with its owner.").toEqual(Object.keys(PUBLISHED_VIEWS).sort());
    const files = ["contexts", "platform", READ_MODELS, "composition", "app"].flatMap((tier) => sourceFiles(path.join(SRC, tier)));
    for (const [view, { owner, readers }] of Object.entries(PUBLISHED_VIEWS)) {
      const foreign = files.filter((file) => ownerOf(file) !== owner && readFileSync(file, "utf8").includes(view)).map((file) => path.relative(ROOT, file).split(path.sep).join("/"));
      expect(foreign, view).toEqual(readers);
    }
  });

  it("catches a Drizzle write, a raw SQL write, an upward import and a read in a typed sql template", () => {
    const table = owners();
    const source = [
      'import { threads, people, mailboxes } from "@/platform/db/schema";',
      "import { conversations } from './schema';",
      "await tx.update(people).set({ name });",
      "await tx.execute(sql`delete from campaign_enrollments where id = ${id}`);",
      "await tx.execute(sql`select 1 from drafts d join follow_up_runs r on r.id = d.run_id`);",
      "const sent = sql<boolean>`exists (select 1 from sends s where s.person_id = people.id)`;",
    ].join("\n");
    expect(foreignWrites("people", source, table)).toEqual(["campaignEnrollments"]);
    expect(foreignWrites("outreach", source, table)).toEqual(["people"]);
    expect(upwardReads("people", source, table)).toEqual(["conversations", "drafts", "followUpRuns", "mailboxes", "sends", "threads"]);
  });

  it("catches a write through an alias, a choice, an interpolated table and sql.raw", () => {
    const table = owners();
    const wrote = (line: string) => foreignWrites("outreach", line, table);
    expect(wrote("const p = people;\nawait tx.update(p).set({ name });")).toEqual(["people"]);
    expect(wrote('const p = alias(people, "p");\nawait tx.delete(p);')).toEqual(["people"]);
    expect(wrote("const t = a ? people : conversations;\nawait tx.update(t).set(row);")).toEqual(["conversations", "people"]);
    expect(wrote("await tx.update(a ? people : conversations).set(row);")).toEqual(["conversations", "people"]);
    expect(wrote("await tx.execute(sql`update ${people} set name = ${name}`);")).toEqual(["people"]);
    expect(wrote("await tx.execute(sql`delete from ${schema.conversations} where id = ${id}`);")).toEqual(["conversations"]);
    expect(wrote('await tx.execute(sql`delete from ${sql.raw("people")} where id = ${id}`);')).toEqual(["people"]);
    expect(wrote("await db.execute(sql`delete from ${sql.raw(table)} where id = ${id}`);")).toEqual(["sql.raw(table)"]);
    expect(wrote("await db.execute(sql`delete from ${sqlName(table)} where id = ${id}`);")).toEqual(["sqlName(table)"]);
    expect(wrote('import { people as p } from "@/platform/db/schema";\nawait db.update(p).set(row);')).toEqual(["people"]);
    expect(wrote("const { people: p } = schema;\nawait db.update(p).set(row);")).toEqual(["people"]);
    // A local name that holds no table, and the context's own tables, are not findings.
    expect(wrote("const key = row.id;\nseen.delete(key);\nawait tx.update(campaigns).set(row);")).toEqual([]);
  });

  it("catches a read through a namespace, a dynamic import and a nested template", () => {
    const read = (source: string) => upwardReads("people", source, owners());
    expect(read('import * as schema from "@/platform/db/schema";\nawait db.select().from(schema.drafts);')).toEqual(["drafts"]);
    expect(read("await db.execute(sql`select 1 from ${schema.drafts} d`);")).toEqual(["drafts"]);
    expect(read('const { drafts } = await import("@/platform/db/schema");\nawait db.select().from(drafts);')).toEqual(["drafts"]);
    expect(read("await db.execute(sql`select p.id ${only ? sql`, p.email` : sql``} from people p join drafts d on d.person_id = p.id`);")).toEqual(["drafts"]);
  });

  it("flags a read of a table in the same layer", () => {
    const source = 'import { deals } from "@/contexts/deals/infrastructure/schema";';
    expect(upwardReads("grid", source, owners())).toEqual(["deals"]);
  });

  it("lets a read model read any table and write none", () => {
    const table = owners();
    const source = [
      'import { campaignEnrollments, messages, people } from "@/platform/db/schema";',
      "await db.select().from(people).innerJoin(campaignEnrollments, on);",
      "await db.update(people).set({ name });",
      "await tx.execute(sql`delete from messages where id = ${id}`);",
      "await db.insert(schema.campaigns).values(row);",
      "await db.delete( conversations ).where(match);",
    ].join("\n");
    expect(upwardReads(READ_MODELS, source, table), "A read model may read every table.").toEqual([]);
    expect(foreignWrites(READ_MODELS, source, table)).toEqual(["campaigns", "conversations", "messages", "people"]);
  });
});
