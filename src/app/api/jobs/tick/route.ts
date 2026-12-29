import { NextResponse } from "next/server";
import { apiError } from "@/app/_lib/api-errors";
import { tickObserver } from "@/platform/jobs/observe";
import { registeredJobs } from "@/composition/job-registry";
import { hasCronSecret } from "@/platform/jobs/cron-secret";
import { withHeartbeat } from "@/platform/jobs/heartbeat";
import { runTick } from "@/platform/jobs/tick";

export const maxDuration = 60;

async function tick(request: Request) {
  if (!hasCronSecret(request)) {
    return apiError(401, "The cron secret is missing or wrong.");
  }
  const report = await withHeartbeat(() => runTick(registeredJobs()));
  // The same log lines and failure records as the embedded scheduler. Observing never fails the response.
  await tickObserver.observe(report).catch(() => undefined);
  return NextResponse.json(report);
}

/** External scheduler entry point (cron service, Cloudflare Cron). */
export const POST = tick;

/** Vercel Cron only issues GET. It sends `Authorization: Bearer $CRON_SECRET`, which `hasCronSecret` checks. */
export const GET = tick;
