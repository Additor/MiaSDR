import { firstParam } from "@/shared/page-param";

/** URL state of the Pipeline board. */
export interface BoardUrlState {
  owner?: string;
  q?: string;
  showAll?: boolean;
}

export function parseBoardUrl(params: Record<string, string | string[] | undefined>): BoardUrlState {
  const owner = firstParam(params.owner)?.trim() || undefined;
  const q = firstParam(params.q)?.trim().slice(0, 200) || undefined;
  return { owner, q, showAll: firstParam(params.showAll) === "1" };
}

export function boardHref(state: BoardUrlState): string {
  const params = new URLSearchParams();
  if (state.owner) params.set("owner", state.owner);
  if (state.q) params.set("q", state.q);
  if (state.showAll) params.set("showAll", "1");
  const qs = params.toString();
  return qs ? `/crm/pipeline?${qs}` : "/crm/pipeline";
}
