import { mergeRows } from "../edit/optimistic";
import type { ChangesPage, GridRow, TablePage } from "./types";

export interface GridTotals {
  /** Rows that match the search and filters. */
  total: number;
  /** Every row of the table. */
  unfiltered: number;
}

/** What one page of the changes feed means for the screen. */
export type ChangesOutcome =
  /** Rows were deleted. The feed cannot name them, so the table loads again. */
  | { kind: "reload" }
  | {
      kind: "merged";
      /** The rows to show, or null when nothing on screen changed. */
      rows: GridRow[] | null;
      totals: GridTotals;
      /** The feed holds rows this view cannot place, so the screen offers a refresh. */
      stale: boolean;
      hasMore: boolean;
    };

/**
 * Where one open table stands against the server: the feed cursor, the totals and which load is the newest. Pure bookkeeping
 * with no React and no requests, so `grid-sync.test.ts` can run a load, a poll and a "load more" in any order.
 *
 * A load replaces the rows, the cursor and the totals together. A poll and a "load more" build on them, so each starts with
 * `beginRead` and drops its answer when `isCurrent()` turned false: a load began meanwhile, and the answer counts from rows
 * that are gone.
 */
export function createGridSync() {
  let started = 0;
  /** The last load that finished, whether it put its rows on screen or failed. Below `started`, a load is on its way. */
  let settled = 0;
  let cursor = "0";
  let totals: GridTotals = { total: 0, unfiltered: 0 };
  let activeJobs = 0;
  let coverageDue = false;

  function jobsAre(count: number) {
    activeJobs = count;
    if (count > 0) coverageDue = true;
  }

  return {
    cursor: () => cursor,
    totals: () => totals,
    activeJobs: () => activeJobs,

    /** Starts a load. `finish()` is false when a newer load began, and then the answer is dropped. */
    beginLoad() {
      const token = ++started;
      return {
        finish(): boolean {
          if (token !== started) return false;
          settled = token;
          return true;
        },
      };
    },

    /** Drops the loads on their way, when the table leaves the screen. */
    cancelLoads(): void {
      started += 1;
    },

    /** Starts a read that builds on the loaded rows. Null while a load is on its way. */
    beginRead(): { isCurrent: () => boolean } | null {
      if (started !== settled) return null;
      const token = started;
      return { isCurrent: () => token === started };
    },

    /** A load's page is on screen. */
    loaded(page: Pick<TablePage, "total" | "unfilteredTotal" | "cursor" | "activeJobs">): void {
      totals = { total: page.total, unfiltered: page.unfilteredTotal };
      cursor = page.cursor;
      jobsAre(page.activeJobs);
    },

    /** Folds one page of the changes feed into `rows`. `tableOrder`: the view shows every row in table order, so new rows go last. */
    changes(rows: readonly GridRow[], page: ChangesPage, tableOrder: boolean): ChangesOutcome {
      cursor = page.cursor;
      jobsAre(page.activeJobs);
      if (page.total < totals.unfiltered) return { kind: "reload" };
      const canAppend = tableOrder && rows.length >= totals.total;
      const merged = mergeRows(rows, page.rows, { canAppend });
      const added = page.total - totals.unfiltered;
      if (added > 0) totals = { total: canAppend ? totals.total + added : totals.total, unfiltered: page.total };
      return { kind: "merged", rows: merged.changed ? merged.rows : null, totals, stale: merged.unplaced > 0 && added > 0, hasMore: page.hasMore };
    },

    /** True once after a run ended: the header's fill rates date from before it, so they are counted again. */
    takeCoverageDue(): boolean {
      if (!coverageDue || activeJobs > 0) return false;
      coverageDue = false;
      return true;
    },
  };
}
