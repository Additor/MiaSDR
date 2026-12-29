import { NotFoundError, ValidationError, type Actor } from "@/shared/errors";
import { formatCount } from "@/shared/format-number";
import { autoRunDescendants, cascadeTargets, inputsReady, RUNNABLE_TYPES, runRoots } from "../domain/enrichment-cascade";
import { assertWithinLimits, DEFAULT_CASCADE_LIMITS, MAX_SCAN_ROWS, ORG_MAX_PENDING_CELLS, planCascade, resolveFirstN, resolveMaxRows, SCAN_PAGE_ROWS, type CascadeCandidate, type RunRequest } from "../domain/enrichment-run-limits";
import { cellText, hasCellValue, ownCell } from "../domain/enrichment-templates";
import type { AdapterRegistry, CellRunView, EnqueueTarget, GridRunStore, JobCounts, ProviderImpact, ProviderStore, ProviderUsage } from "./enrichment-ports";
import { cellEstimate, estimateColumn, type ColumnEstimate, type ProviderEstimate } from "./enrichment-cost";
import { DAY_MS } from "@/shared/utc-day";
import { must } from "@/shared/must";

export interface RunDeps {
  store: GridRunStore;
  providers: ProviderStore;
  adapters: AdapterRegistry;
  now: () => Date;
  /** Asks this process to run the queued cells now instead of at the next tick. Called after the queue write commits; its failure never reaches the caller. */
  kick?: () => void;
}

/** The queue write is committed. The kick only schedules a later pass, so it cannot slow or fail the request. */
function kickWorker(deps: RunDeps, queued: number): void {
  if (queued <= 0) return;
  try {
    deps.kick?.();
  } catch {
    // The tick picks the cells up.
  }
}

export interface RunReport {
  queued: number;
  rows: number;
  columns: string[];
  /** The names of `columns`, for the run dialog. */
  columnNames: string[];
  /** Cells the run queues, or would queue on a dry run. */
  cells: number;
  /** Of those, and of the auto-run columns they set off, the cells an AI column answers: calls on the organization's AI key, outside the provider totals. */
  aiCells: number;
  /** Highest cost in cents the run can add up to, from each provider's price, auto-run columns it sets off included. */
  worstCaseCostCents: number;
  /** Highest number of vendor credits the run can use, counted the same way. */
  worstCaseCredits: number;
  /** Calls, credits and cents per provider at worst. */
  providers: ProviderEstimate[];
  /** Names of the auto-run columns that fill after this run and are counted in the totals. */
  dependents: string[];
  /** On a dry run: the limit the run would break, in the words the real run would refuse with. */
  problem?: string;
  jobs: JobCounts;
}

async function requireTable(deps: RunDeps, actor: Actor, tableId: string): Promise<boolean> {
  const autoRun = await deps.store.tableAutoRun(actor.organizationId, tableId);
  if (autoRun === null) throw new NotFoundError("Table not found");
  return autoRun;
}

/**
 * Queues the runnable columns for the chosen rows. With no column, only the roots of the dependency graph are
 * queued; the dependents follow when their inputs land. Re-running is idempotent: a cell has one job.
 */
export async function requestRun(deps: RunDeps, actor: Actor, tableId: string, request: RunRequest = {}): Promise<RunReport> {
  const tableAutoRun = await requireTable(deps, actor, tableId);
  const org = actor.organizationId;
  const maxRows = resolveMaxRows(request.maxRows);
  if (request.maxCostCents !== undefined && (!Number.isFinite(request.maxCostCents) || request.maxCostCents < 0)) throw new ValidationError("maxCostCents must be zero or more.");

  const columns = await deps.store.listColumns(org, tableId);
  const runnable = columns.filter((c) => RUNNABLE_TYPES.has(c.type));
  if (runnable.length === 0) throw new ValidationError("This table has no enrichment, waterfall or AI columns.");
  let targets = runnable;
  if (request.columnKey) {
    const one = runnable.find((c) => c.key === request.columnKey);
    if (!one) throw new ValidationError(`"${request.columnKey}" is not a runnable column.`);
    targets = [one];
  } else {
    targets = runRoots(columns).map((root) => must(runnable.find((c) => c.key === root.key), "the root column"));
  }

  const perCell = new Map<string, ColumnEstimate>();
  for (const column of targets) perCell.set(column.key, await estimateColumn(deps, org, column, true));
  // Auto-run columns the run sets off spend too: each counts once per row the run touches, at its lenient worst case.
  const dependents = tableAutoRun ? autoRunDescendants(columns, targets.map((c) => c.key)) : [];
  const dependentEstimates: ColumnEstimate[] = [];
  for (const column of dependents) {
    const estimate = await cellEstimate(deps, org, must(columns.find((c) => c.key === column.key), "the dependent column"));
    if (estimate.reachable) dependentEstimates.push(estimate);
  }

  const firstN = resolveFirstN(request.firstN, maxRows);
  // Duplicate ids count once: pressing a cell twice is still one row.
  const rowIds = request.rowIds ? [...new Set(request.rowIds)] : undefined;
  if (rowIds !== undefined && rowIds.length > maxRows && firstN === undefined) {
    throw new ValidationError(`This run covers ${formatCount(rowIds.length)} rows and the row limit is ${formatCount(maxRows)}. Select fewer rows or raise the row limit.`);
  }

  // A runner counts as filled only when every output column it fills has been written by a run too: a field added as a
  // column later has no run on rows the ledger could not fill, and "only empty cells" must still reach them.
  const outputsWritten = (column: (typeof targets)[number], meta: Record<string, unknown> | undefined) =>
    Object.values(((column.config as { outputs?: Record<string, string> }).outputs ?? {})).every((key) => !meta || meta[key] !== undefined);
  // The cells one row adds to the queue: inputs ready, and empty when the run skips filled cells.
  const cellsOf = (row: { id: string; cells: Record<string, unknown>; cellMeta?: Record<string, unknown> }): EnqueueTarget[] => {
    const cells: EnqueueTarget[] = [];
    for (const column of targets) {
      if (!inputsReady(column, row.cells)) continue;
      // A value a person typed (no run state) counts as filled, as before.
      if (request.onlyEmpty && hasCellValue(row.cells[column.key]) && (column.type === "ai" || row.cellMeta?.[column.key] === undefined || outputsWritten(column, row.cellMeta))) continue;
      const delay = Number((column.config as { delaySeconds?: unknown }).delaySeconds ?? 0);
      cells.push({ rowId: row.id, columnKey: column.key, delaySeconds: Number.isFinite(delay) && delay > 0 ? delay : 0 });
    }
    return cells;
  };

  const queue: EnqueueTarget[] = [];
  const isAi = (key: string) => columns.find((c) => c.key === key)?.type === "ai";
  const aiDependents = dependents.filter((c) => isAi(c.key)).length;
  let aiCells = 0;
  let worst = 0;
  let credits = 0;
  const byProvider = new Map<string, ProviderEstimate>();
  const spend = (estimate: ColumnEstimate) => {
    worst += estimate.cents;
    credits += estimate.credits;
    for (const p of estimate.providers) {
      const sum = byProvider.get(p.key) ?? { key: p.key, name: p.name, calls: 0, credits: 0, cents: 0 };
      byProvider.set(p.key, { ...sum, calls: sum.calls + p.calls, credits: sum.credits + p.credits, cents: sum.cents + p.cents });
    }
  };
  const add = (cells: EnqueueTarget[]) => {
    for (const cell of cells) {
      queue.push(cell);
      if (isAi(cell.columnKey)) aiCells += 1;
      const estimate = perCell.get(cell.columnKey);
      if (estimate) spend(estimate);
    }
    if (cells.length > 0) {
      for (const estimate of dependentEstimates) spend(estimate);
      aiCells += aiDependents;
    }
  };
  let rowCount: number;
  if (firstN === undefined) {
    // One extra row tells us the table is bigger than the limit without reading all of it.
    const rows = await deps.store.listRows(org, tableId, { rowIds, limit: maxRows + 1 });
    for (const row of rows) add(cellsOf(row));
    rowCount = rows.length;
  } else {
    // Walk the table in order, page by page, and stop once N rows have something to run.
    rowCount = 0;
    for (let offset = 0; rowCount < firstN && offset < MAX_SCAN_ROWS; offset += SCAN_PAGE_ROWS) {
      const page = await deps.store.listRows(org, tableId, { rowIds, limit: SCAN_PAGE_ROWS, offset });
      for (const row of page) {
        const cells = cellsOf(row);
        if (cells.length === 0) continue;
        add(cells);
        if (++rowCount >= firstN) break;
      }
      if (page.length < SCAN_PAGE_ROWS) break;
    }
  }
  const estimate = { cells: queue.length, aiCells, rows: rowCount, columns: targets.map((c) => c.key), columnNames: targets.map((c) => c.name), worstCaseCostCents: worst, worstCaseCredits: credits, providers: [...byProvider.values()], dependents: dependents.map((c) => columns.find((x) => x.key === c.key)?.name ?? c.key) };
  if (request.dryRun) {
    let problem: string | undefined;
    try {
      assertWithinLimits({ rows: rowCount, worstCaseCents: worst, maxRows, maxCostCents: request.maxCostCents });
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      problem = error.message;
    }
    return { queued: 0, ...estimate, ...(problem ? { problem } : {}), jobs: await deps.store.counts(org, tableId) };
  }
  assertWithinLimits({ rows: rowCount, worstCaseCents: worst, maxRows, maxCostCents: request.maxCostCents });

  const queued = await deps.store.enqueue(org, tableId, queue, { priority: request.columnKey ? 10 : 0, now: deps.now(), fresh: request.fresh === true });
  kickWorker(deps, queued);
  return { queued, ...estimate, jobs: await deps.store.counts(org, tableId) };
}

/** Rows a preview reads at most. Past it the preview says "more", as the run's own row limit stops there too. */
export const PREVIEW_MAX_ROWS = 10_000;
const SAMPLE_CHARS = 40;

/** What a new enrichment column would do before it exists, for the enrichment dialog. */
export interface EnrichmentPreview {
  /** Rows read, up to PREVIEW_MAX_ROWS. */
  rows: number;
  /** Of those, the rows whose mapped inputs cover the action: the cells a run would call a provider for. */
  ready: number;
  /** True when the table has rows past PREVIEW_MAX_ROWS. */
  more: boolean;
  /** The first value of each column, cut to a few words, so the dialog can show what a column holds. */
  samples: Record<string, string>;
  /** One cell at worst, from the providers as they are now. */
  perCell: { cents: number; credits: number; providers: ProviderEstimate[] };
}

/**
 * Counts the rows a column with these steps and inputs could run on, and what one of its cells can cost, without
 * creating it. Inputs that name no column are left out, as the column itself would refuse them.
 */
export async function previewEnrichment(deps: RunDeps, actor: Actor, tableId: string, request: { steps: Array<{ providerKey: string; actionKey: string }>; inputs: Record<string, string> }): Promise<EnrichmentPreview> {
  await requireTable(deps, actor, tableId);
  const org = actor.organizationId;
  const columns = await deps.store.listColumns(org, tableId);
  const known = new Set(columns.map((c) => c.key));
  const inputs = Object.fromEntries(Object.entries(request.inputs).filter(([, key]) => known.has(key)));
  const steps = request.steps.slice(0, 8);
  const config = steps.length === 1 ? { providerKey: steps[0].providerKey, actionKey: steps[0].actionKey, inputs } : { steps, inputs };
  const draft = { id: "", key: "", name: "this column", position: 0, updatedAt: new Date(0), type: steps.length === 1 ? "enrichment" : "waterfall", config, dependsOn: [], autoRun: false };
  const estimate = steps.length === 0 ? { cents: 0, credits: 0, providers: [] } : await cellEstimate(deps, org, draft);

  let rows = 0;
  let ready = 0;
  const samples: Record<string, string> = {};
  for (let offset = 0; offset < PREVIEW_MAX_ROWS + 1; offset += SCAN_PAGE_ROWS) {
    const page = await deps.store.listRows(org, tableId, { limit: Math.min(SCAN_PAGE_ROWS, PREVIEW_MAX_ROWS + 1 - offset), offset });
    for (const row of page) {
      if (rows === PREVIEW_MAX_ROWS) return { rows, ready, more: true, samples, perCell: { cents: estimate.cents, credits: estimate.credits, providers: estimate.providers } };
      rows += 1;
      if (Object.keys(inputs).length > 0 && inputsReady(draft, row.cells)) ready += 1;
      for (const column of columns) {
        if (samples[column.key] !== undefined) continue;
        const value = ownCell(row.cells, column.key);
        if (hasCellValue(value)) samples[column.key] = cellText(value).slice(0, SAMPLE_CHARS);
      }
    }
    if (page.length < SCAN_PAGE_ROWS) break;
  }
  return { rows, ready, more: false, samples, perCell: { cents: estimate.cents, credits: estimate.credits, providers: estimate.providers } };
}

/** The Stop button. Queued cells go back to idle, each with a `cancelled` ledger row. A cell that is mid-call finishes. */
export async function cancelRun(deps: RunDeps, actor: Actor, tableId: string): Promise<{ cancelled: number; jobs: JobCounts }> {
  await requireTable(deps, actor, tableId);
  const cancelled = await deps.store.cancel(actor.organizationId, tableId, actor.via ? "agent" : "person");
  return { cancelled, jobs: await deps.store.counts(actor.organizationId, tableId) };
}

/** Re-queues failed cells only. Cells that succeeded, missed or were cancelled stay as they are. */
export async function retryFailedCells(deps: RunDeps, actor: Actor, tableId: string, columnKey?: string): Promise<{ retried: number; jobs: JobCounts }> {
  await requireTable(deps, actor, tableId);
  const retried = await deps.store.retryFailed(actor.organizationId, tableId, { columnKey, now: deps.now() });
  kickWorker(deps, retried);
  return { retried, jobs: await deps.store.counts(actor.organizationId, tableId) };
}

export async function runStatus(deps: RunDeps, actor: Actor, tableId: string): Promise<JobCounts> {
  await requireTable(deps, actor, tableId);
  return deps.store.counts(actor.organizationId, tableId);
}

export interface CascadeReport {
  queued: number;
  /** Cells the auto-run caps held back. They are marked `skipped: cap` and wait for a person to run them. */
  skippedByCap: number;
}

/**
 * Cell edits, pastes and imports call this: queues the auto-run columns that read what changed, within the cascade
 * limits (rows per column, worst-case cost, room left in the organization's queue). Cells the limits hold back are
 * marked `skipped: cap` and counted so the caller can tell the person. Honors the table and column auto-run switches.
 */
export async function cascadeFromEdits(deps: RunDeps, organizationId: string, tableId: string, changes: ReadonlyMap<string, readonly string[]>): Promise<CascadeReport> {
  const none: CascadeReport = { queued: 0, skippedByCap: 0 };
  if (changes.size === 0 || !(await deps.store.tableAutoRun(organizationId, tableId))) return none;
  const rowIds = [...changes.keys()];
  const [columns, rows] = await Promise.all([deps.store.listColumns(organizationId, tableId), deps.store.listRows(organizationId, tableId, { rowIds, limit: rowIds.length })]);
  const byKey = new Map(columns.map((c) => [c.key, c]));
  const centsByColumn = new Map<string, number>();
  const candidates: CascadeCandidate[] = [];
  for (const row of rows) {
    for (const column of cascadeTargets(columns, row.cells, changes.get(row.id) ?? [])) {
      if (!centsByColumn.has(column.key)) {
        const estimate = await cellEstimate(deps, organizationId, must(byKey.get(column.key), "the dependent column"));
        centsByColumn.set(column.key, estimate.reachable ? estimate.cents : -1);
      }
      // Every provider of the column is disconnected or lacks its key: queuing it would only fail.
      if ((centsByColumn.get(column.key) ?? 0) < 0) continue;
      const delay = Number((column.config as { delaySeconds?: unknown }).delaySeconds ?? 0);
      candidates.push({ rowId: row.id, columnKey: column.key, cents: centsByColumn.get(column.key) ?? 0, delaySeconds: Number.isFinite(delay) && delay > 0 ? delay : 0 });
    }
  }
  if (candidates.length === 0) return none;
  const room = Math.max(0, ORG_MAX_PENDING_CELLS - (await deps.store.pendingCells(organizationId)));
  const plan = planCascade(candidates, { ...DEFAULT_CASCADE_LIMITS, room });
  const now = deps.now();
  const queued = plan.allowed.length > 0 ? await deps.store.enqueue(organizationId, tableId, plan.allowed, { priority: 0, now }) : 0;
  kickWorker(deps, queued);
  if (plan.skipped.length > 0) await deps.store.markSkipped(organizationId, tableId, plan.skipped, now);
  return { queued, skippedByCap: plan.skipped.length };
}

/** What turning a provider off or disconnecting it touches, for the confirmation. */
export async function providerImpact(deps: RunDeps, actor: Actor, providerId: string): Promise<ProviderImpact> {
  const provider = await deps.providers.get(actor.organizationId, providerId);
  if (!provider) throw new NotFoundError("Provider not found");
  return deps.store.providerImpact(actor.organizationId, provider.key);
}

export const USAGE_DAYS = 30;

/** Each provider's calls, results, credits and cost in the organization over the last `days` days. */
export async function providerUsage(deps: RunDeps, actor: Actor, days = USAGE_DAYS): Promise<{ days: number; usage: ProviderUsage[] }> {
  const span = Math.max(1, Math.min(365, Math.floor(days)));
  return { days: span, usage: await deps.store.providerUsage(actor.organizationId, new Date(deps.now().getTime() - span * DAY_MS)) };
}

/** Run ledger of one cell, newest first. Output columns resolve to the column that produced them. */
export async function cellRuns(deps: RunDeps, actor: Actor, tableId: string, rowId: string, columnKey: string): Promise<{ sourceColumnKey: string; runs: CellRunView[] }> {
  await requireTable(deps, actor, tableId);
  const columns = await deps.store.listColumns(actor.organizationId, tableId);
  const column = columns.find((c) => c.key === columnKey);
  if (!column) throw new NotFoundError("Cell not found");
  const source = typeof column.config.sourceColumnKey === "string" && (column.type === "integration_output" || column.type === "ai_output") ? column.config.sourceColumnKey : column.key;
  const owner = columns.find((c) => c.key === source);
  if (!owner || !RUNNABLE_TYPES.has(owner.type)) throw new NotFoundError("This cell has no run history.");
  return { sourceColumnKey: source, runs: await deps.store.cellRuns(actor.organizationId, tableId, rowId, source, 50) };
}
