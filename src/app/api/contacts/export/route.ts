import { z } from "zod";
import { organizationTimeZone } from "@/composition/person-lifecycle";
import { exportContactsCsv } from "@/contexts/deals/application/deals";
import { dealsDeps } from "@/composition/deals";
import { MAX_MATCHING_IDS } from "@/contexts/people/domain/lead-filter";
import { withActor } from "@/app/_lib/api";
import { PayloadTooLargeError, type Actor } from "@/shared/errors";
import { csvResponse } from "@/app/_lib/csv-response";
import { formatCount } from "@/shared/format-number";

/*
 * The Contacts CSV: UTF-8 with BOM, formula-safe cells, batches of 1,000 rows, dates in the organization's
 * time zone.
 */

type Scope = Parameters<typeof exportContactsCsv>[2];

async function csv(actor: Actor, scope: Scope): Promise<Response> {
  return csvResponse(exportContactsCsv(dealsDeps(), actor, scope, await organizationTimeZone(actor.organizationId)), `contacts-${new Date().toISOString().slice(0, 10)}.csv`);
}

/** The contacts that match the list filter (`q`, `owner`, `stage`), as Export CSV on the Contacts list. */
export function GET(request: Request) {
  return withActor((actor) => {
    const { q, owner, stage } = Object.fromEntries(new URL(request.url).searchParams);
    return csv(actor, { filter: { q, owner, stage } });
  });
}

const idsSchema = z.object({ ids: z.array(z.string().max(64)).min(1).max(50_000) });

/** Export selected: up to 5,000 contact ids. 413 above that. Ids of leads or of another organization export nothing. */
export function POST(request: Request) {
  return withActor(async (actor) => {
    const { ids } = idsSchema.parse(await request.json());
    if (ids.length > MAX_MATCHING_IDS) throw new PayloadTooLargeError(`Export up to ${formatCount(MAX_MATCHING_IDS)} contacts at a time.`);
    return csv(actor, { ids });
  });
}
