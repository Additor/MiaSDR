import { listMcpToolCalls } from "@/contexts/agent-access/application/mcp-tool-calls";
import { mcpToolCallDeps } from "@/contexts/agent-access/infrastructure/mcp-composition";
import { withAdmin } from "@/app/_lib/api";
import { isUuid } from "@/shared/uuid";

/** One page of agent activity, newest first. `?reads=1` includes read calls; `?before=<call id>` pages back. */
export const GET = (request: Request) =>
  withAdmin("Only an owner or admin can see agent activity.", (actor) => {
    const params = new URL(request.url).searchParams;
    const before = params.get("before");
    return listMcpToolCalls(mcpToolCallDeps(), actor, { writesOnly: params.get("reads") !== "1", before: before && isUuid(before) ? before : null });
  });
