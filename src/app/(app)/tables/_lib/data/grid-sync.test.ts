import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { mergeLoaded } from "../edit/merge-loaded";
import { createGridSync } from "./grid-sync";
import type { ChangesPage, GridRow, TablePage } from "./types";

const row = (id: number, version: number): GridRow => ({ id: `r${id}`, position: id, cells: { v: version }, cellMeta: {}, version });
const changes = (over: Partial<ChangesPage>): ChangesPage => ({ rows: [], cursor: "1", hasMore: false, total: 2, activeJobs: 0, ...over });

/** A sync with rows r1 and r2 of two on screen. */
function opened(activeJobs = 0) {
  const sync = createGridSync();
  sync.beginLoad().finish();
  sync.loaded({ total: 2, unfilteredTotal: 2, cursor: "0", activeJobs });
  return { sync, rows: [row(1, 1), row(2, 2)] };
}

describe("createGridSync", () => {
  it("keeps only the newest load", () => {
    const sync = createGridSync();
    const first = sync.beginLoad();
    const second = sync.beginLoad();
    expect([first.finish(), second.finish()]).toEqual([false, true]);
  });

  it("starts no poll while a load is on its way, and drops one a load overtook", () => {
    const { sync } = opened();
    const read = sync.beginRead();
    expect(read?.isCurrent()).toBe(true);
    const load = sync.beginLoad();
    expect(sync.beginRead()).toBeNull();
    load.finish();
    expect(read?.isCurrent()).toBe(false);
    expect(sync.beginRead()?.isCurrent()).toBe(true);
  });

  it("appends new rows to a full table in table order, and counts them", () => {
    const { sync, rows } = opened();
    const outcome = sync.changes(rows, changes({ rows: [row(3, 3)], total: 3 }), true);
    expect(outcome).toMatchObject({ kind: "merged", totals: { total: 3, unfiltered: 3 }, stale: false });
    expect(outcome.kind === "merged" && outcome.rows?.map((r) => r.id)).toEqual(["r1", "r2", "r3"]);
  });

  it("offers a refresh when a sorted or filtered view cannot place a new row", () => {
    const { sync, rows } = opened();
    expect(sync.changes(rows, changes({ rows: [row(3, 3)], total: 3 }), false)).toEqual({ kind: "merged", rows: null, totals: { total: 2, unfiltered: 3 }, stale: true, hasMore: false });
  });

  it("asks for a load when rows were deleted", () => {
    const { sync, rows } = opened();
    expect(sync.changes(rows, changes({ total: 1 }), true)).toEqual({ kind: "reload" });
  });

  it("asks for the fill rates once after a run ended", () => {
    const { sync, rows } = opened(4);
    expect(sync.takeCoverageDue()).toBe(false);
    sync.changes(rows, changes({ activeJobs: 0 }), true);
    expect([sync.takeCoverageDue(), sync.takeCoverageDue()]).toEqual([true, false]);
  });
});

/*
 * The browser against a small server, with every answer delivered late and in any order. The hook's own steps are repeated
 * here: a load replaces the rows, a poll folds changes in. Once the last answers arrive and one more poll runs, the screen
 * must show the server's rows, and at no point may a late poll bring back a row that a newer load dropped.
 */
interface Step {
  do: "edit" | "add" | "remove" | "load" | "poll" | "answer";
  /** Which row, or which waiting answer. */
  at: number;
}

const step: fc.Arbitrary<Step> = fc.record({ do: fc.constantFrom("edit", "add", "remove", "load", "poll", "answer"), at: fc.nat(20) });

function world(pageSize: number) {
  let clock = 3;
  let server = [row(1, 1), row(2, 2), row(3, 3)];
  let screen: GridRow[] = [];
  let total = 0;
  /** Rows deleted before a load that is on screen read the table: no later answer may bring them back. */
  const gone = new Set<string>();
  const deleted = new Set<string>();
  const sync = createGridSync();
  const inFlight: Array<() => void> = [];

  function load() {
    const call = sync.beginLoad();
    const deletedThen = [...deleted];
    const page: Pick<TablePage, "rows" | "total" | "unfilteredTotal" | "cursor" | "activeJobs"> = { rows: [...server], total: server.length, unfilteredTotal: server.length, cursor: String(clock), activeJobs: 0 };
    inFlight.push(() => {
      if (!call.finish()) return;
      for (const id of deletedThen) gone.add(id);
      screen = mergeLoaded(screen, page.rows);
      sync.loaded(page);
      total = page.total;
    });
  }
  function poll() {
    const read = sync.beginRead();
    if (!read) return;
    const newer = server.filter((r) => r.version > Number(sync.cursor())).sort((a, b) => a.version - b.version);
    const rows = newer.slice(0, pageSize);
    const hasMore = newer.length > rows.length;
    const page: ChangesPage = { rows, cursor: hasMore ? String(rows.at(-1)!.version) : String(clock), hasMore, total: server.length, activeJobs: 0 };
    inFlight.push(() => {
      if (!read.isCurrent()) return;
      const outcome = sync.changes(screen, page, true);
      if (outcome.kind === "reload") return load();
      if (outcome.rows) screen = outcome.rows;
      total = outcome.totals.total;
      if (outcome.hasMore) poll();
    });
  }
  const answer = (at: number) => inFlight.splice(at % Math.max(1, inFlight.length), 1).forEach((deliver) => deliver());
  const settle = () => {
    while (inFlight.length > 0) answer(0);
  };
  load();
  settle();
  return {
    run(s: Step) {
      if (s.do === "load") load();
      else if (s.do === "poll") poll();
      else if (s.do === "answer") answer(s.at);
      else if (s.do === "add") server = [...server, row(++clock, clock)];
      else if (server.length > 0) {
        const target = server[s.at % server.length];
        if (s.do === "remove") deleted.add(target.id);
        server = s.do === "remove" ? server.filter((r) => r !== target) : server.map((r) => (r === target ? { ...r, version: ++clock, cells: { v: clock } } : r));
      }
    },
    ghosts: () => screen.filter((r) => gone.has(r.id)),
    finish() {
      settle();
      poll();
      settle();
      return { screen, total, server };
    },
  };
}

describe("a table that loads and polls at the same time", () => {
  it("shows the server's rows once the answers have landed, in whatever order they came", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40, size: "max" }), (steps) => {
        const w = world(100);
        for (const s of steps) {
          w.run(s);
          expect(w.ghosts()).toEqual([]);
        }
        const { screen, total, server } = w.finish();
        // The feed names no deleted row. An equal count of adds and deletes between two polls hides the delete until the next load.
        const known = new Map(screen.map((r) => [r.id, r.version]));
        for (const r of server) expect(known.get(r.id)).toBe(r.version);
        expect(total).toBeGreaterThanOrEqual(server.length);
      }),
      { numRuns: 2_000 },
    );
  });
});
