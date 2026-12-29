import { exportLeadsCsv } from "@/contexts/people/application/lead-management";
import { parseLeadFilter } from "@/contexts/people/domain/lead-filter";
import { leadDeps } from "@/composition/leads";
import { withActor } from "@/app/_lib/api";
import { csvResponse } from "@/app/_lib/csv-response";

/** Streams the leads matching the list filter params (`q`, `campaign`, `email`, `ids` and the rest, see `parseLeadFilter`) as CSV: UTF-8 with BOM, formula-safe cells, batches of 1,000 rows. */
export const GET = (request: Request) =>
  withActor(async (actor) => {
    const params = new URL(request.url).searchParams;
    const filter = parseLeadFilter((key) => params.get(key));

    return csvResponse(exportLeadsCsv(leadDeps(), actor, filter), `leads-${new Date().toISOString().slice(0, 10)}.csv`);
  });
