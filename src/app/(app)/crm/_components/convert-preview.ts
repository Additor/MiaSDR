import { runApiAction, type ActionResult } from "@/app/_lib/api-action";
import { callApi } from "@/app/_lib/api-client";
import type { ConvertPreview } from "./deal-effects";

/** What converting these leads to contacts would change. A read sent as POST: nothing changes, so no page reloads. */
export function convertPreview(ids: string[]): Promise<ActionResult<ConvertPreview>> {
  return runApiAction(callApi<ConvertPreview>("/api/leads/convert/preview", "POST", { ids }), { expectData: true });
}
