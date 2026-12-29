import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { specifiers, target } from "./context-layers";

/**
 * The public surface of a context for UI code: `src/app` and `src/components`. Pages and route handlers import a context's `domain/` and
 * `application/` freely, but from `infrastructure/` only its composition files (`composition.ts`, `*-composition.ts`),
 * which hand out wired deps, plus the identity entry points below. Everything else in `infrastructure/` is private, so
 * a context can rename or split a store without touching a route.
 */

/** Identity's auth entry points: the session readers, the Better Auth handler and client, and the sign-up facts. */
const PUBLIC_INFRASTRUCTURE = new Set(["identity/infrastructure/mcp-oauth", "identity/infrastructure/session", "identity/infrastructure/auth-client", "identity/infrastructure/auth", "identity/infrastructure/signup-facts"]);

/** UI files that still import a private infrastructure module, as the code stood when the rule arrived. Shrink only. */
const PRIVATE_IMPORTS: Record<string, string[]> = {
  "src/app/api/dev/inbound/route.ts": ["outreach/email/infrastructure/fake-mailbox-provider"],
  "src/app/api/grid/tables/[tableId]/import/route.ts": ["grid/infrastructure/parse-upload"],
  "src/app/api/webhooks/dev-fakes/route.ts": ["identity/infrastructure/e2e-rate-limit", "outreach/email/infrastructure/fake-mailbox-provider", "outreach/linkedin/infrastructure/fake-linkedin-gateway"],
};

const ROOT = path.resolve(__dirname, "../..");

function appFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) appFiles(full, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

/** The private infrastructure modules `source` imports, by alias or relative path, as `<context>[/<subdomain>]/infrastructure/<module>`. */
export function privateImports(file: string, source: string): string[] {
  const found = new Set<string>();
  for (const specifier of specifiers(source)) {
    const imported = target(file, specifier)?.match(/^contexts\/((?:[^/]+\/)+infrastructure\/.+)$/)?.[1];
    if (!imported || /(^|-)composition$/.test(imported.split("/").pop() ?? "") || PUBLIC_INFRASTRUCTURE.has(imported)) continue;
    found.add(imported);
  }
  return [...found].sort();
}

describe("app boundaries", () => {
  it("imports private infrastructure only where the shrink-only list allows it", () => {
    const found: Record<string, string[]> = {};
    for (const file of ["src/app", "src/components"].flatMap((dir) => appFiles(path.join(ROOT, dir)))) {
      const hits = privateImports(file, readFileSync(file, "utf8"));
      if (hits.length > 0) found[path.relative(ROOT, file).split(path.sep).join("/")] = hits;
    }
    expect(found, "Pages and routes take wired deps from the context's composition file. Export what is missing there.").toEqual(PRIVATE_IMPORTS);
  });

  it("tells a composition and an entry point from a private module", () => {
    const source = [
      'import { mailboxDeps } from "@/contexts/outreach/infrastructure/composition";',
      'import { linkedinJobs } from "@/contexts/outreach/linkedin/infrastructure/linkedin-composition";',
      'import { requireOrgContext } from "@/contexts/identity/infrastructure/session";',
      'import { drizzleLeadStore } from "@/contexts/people/infrastructure/drizzle-lead-store";',
      'const q = await import("@/contexts/people/infrastructure/queries");',
      'import { VENDORS } from "@/contexts/grid/enrichment/infrastructure/vendors/index";',
      'import { usage } from "@/contexts/agent-access/infrastructure/drizzle-agent-usage-store";',
      'import { fit } from "../../contexts/people/infrastructure/lead-fit-store";',
    ].join("\n");
    expect(privateImports(path.join(ROOT, "src/app/api/example.ts"), source)).toEqual([
      "agent-access/infrastructure/drizzle-agent-usage-store",
      "grid/enrichment/infrastructure/vendors/index",
      "people/infrastructure/drizzle-lead-store",
      "people/infrastructure/lead-fit-store",
      "people/infrastructure/queries",
    ]);
  });
});
