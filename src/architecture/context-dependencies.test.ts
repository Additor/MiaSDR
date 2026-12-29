import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { layerOf, sourceFiles, specifiers, target } from "./context-layers";

/**
 * Context boundaries. Contexts form layers, and a context imports only contexts in lower layers, so the graph has no
 * cycle. A call that would point upward goes through a port the lower context declares, and `src/composition` wires
 * the implementation in; routes may import `src/composition`, no context does. Test files stay out: they wire real
 * ports from other contexts on purpose.
 */


const ROOT = path.resolve(__dirname, "../..");
const SRC = path.join(ROOT, "src");

/** The imports of `file` whose target starts with one of `forbidden`, as "file -> specifier". */
export function violations(file: string, source: string, forbidden: readonly string[]): string[] {
  return specifiers(source)
    .filter((s) => {
      const t = target(file, s);
      return t !== null && forbidden.some((prefix) => t === prefix || t.startsWith(`${prefix}/`));
    })
    .map((s) => `${path.relative(ROOT, file)} -> ${s}`);
}

const CONTEXT_FORBIDDEN = ["composition", "read-models", "app", "components"];

/** The imports of `file` (under src/contexts/<context>) that reach a context in the same or a higher layer. */
export function upwardImports(file: string, source: string): string[] {
  const own = path.relative(SRC, file).split(path.sep)[1];
  return specifiers(source)
    .filter((s) => {
      const other = target(file, s)?.match(/^contexts\/([^/]+)/)?.[1];
      return other !== undefined && other !== own && layerOf(other) >= layerOf(own);
    })
    .map((s) => `${path.relative(ROOT, file)} -> ${s}`);
}

/**
 * The tiers under src, lowest first: `shared` (the kernel: errors, env, time, formatting), `platform` (database client,
 * schema barrel, job runtime, files, credentials), the contexts, `read-models` (screen reads across contexts),
 * `composition`, then `app`. A tier imports only lower tiers. `shared` imports no framework or driver either.
 */
const TIER_FORBIDDEN: Record<string, { paths: string[]; packages: RegExp | null }> = {
  shared: { paths: ["contexts", "platform", "read-models", "composition", "app", "components"], packages: /^(next|react|drizzle-orm|postgres)(\/|$)/ },
  platform: { paths: ["read-models", "composition", "app", "components"], packages: null },
  // Read models join the tables of several contexts for one screen. They read; the table ownership test fails any write.
  "read-models": { paths: ["composition", "app", "components"], packages: null },
  // Composition wires contexts together. A query there is a rule no context owns, so tables and drivers stay out.
  composition: { paths: ["app", "components", "platform/db/schema"], packages: /^(drizzle-orm|postgres)(\/|$)/ },
};

/**
 * Context modules a read model may import beyond `domain/` and the schema files, each with its reason. A read model
 * reads; `application/` and the rest of `infrastructure/` hold use cases and writers (`deleteDoNotContactTx`), so a read
 * model that needs one belongs in `src/composition` instead. Keep it short.
 */
const READ_MODEL_IMPORTS: Record<string, string> = {};

/** The context modules `file` (under src/read-models) imports that are not `domain/`, a schema file or on `READ_MODEL_IMPORTS`. Type-only imports count. */
export function readModelImports(file: string, source: string): string[] {
  return specifiers(source)
    .filter((s) => {
      const t = target(file, s);
      if (!t?.startsWith("contexts/")) return false;
      if (/^contexts\/[^/]+\/(?:[^/]+\/)*domain\//.test(t)) return false;
      if (/^contexts\/[^/]+\/(?:[^/]+\/)*infrastructure\/(?:schema|follow-ups-schema)$/.test(t)) return false;
      return !(t in READ_MODEL_IMPORTS);
    })
    .map((s) => `${path.relative(ROOT, file)} -> ${s}`);
}

/** Platform files that import a context, as the code stood when the rule arrived. Shrink only. */
const PLATFORM_CONTEXT_IMPORTS: Record<string, string[]> = {
  // The schema barrel: the Drizzle client and migrations see every table through it.
  "src/platform/db/schema.ts": [
    "@/contexts/agent-access/infrastructure/schema",
    "@/contexts/brain/infrastructure/schema",
    "@/contexts/conversations/after-reply/infrastructure/follow-ups-schema",
    "@/contexts/conversations/infrastructure/schema",
    "@/contexts/deals/infrastructure/schema",
    "@/contexts/grid/infrastructure/schema",
    "@/contexts/identity/infrastructure/schema",
    "@/contexts/integrations/infrastructure/schema",
    "@/contexts/mia/infrastructure/schema",
    "@/contexts/outreach/infrastructure/schema",
    "@/contexts/people/infrastructure/schema",
    "@/contexts/tenancy/infrastructure/schema",
  ],
  "src/platform/db/columns.ts": ["@/contexts/tenancy/infrastructure/schema"],
};

/** `{ file: specifiers }` of the files under `tier` that import what the tier may not. */
function tierViolations(tier: keyof typeof TIER_FORBIDDEN): string[] {
  const rule = TIER_FORBIDDEN[tier];
  const out: string[] = [];
  for (const file of sourceFiles(path.join(SRC, tier))) {
    const source = readFileSync(file, "utf8");
    out.push(...violations(file, source, rule.paths));
    if (rule.packages) for (const s of specifiers(source)) if (rule.packages.test(s)) out.push(`${path.relative(ROOT, file)} -> ${s}`);
  }
  return out;
}

describe("tier dependencies", () => {
  it("keeps src/shared free of every tier above it, frameworks and drivers", () => {
    expect(tierViolations("shared"), "src/shared sits below every tier: pass the value in, or move the code to the tier that owns it.").toEqual([]);
  });

  it("keeps src/platform free of read models, composition, app and UI", () => {
    expect(tierViolations("platform"), "src/platform sits below the contexts and the UI: declare a port here, or move the code up to the caller.").toEqual([]);
  });

  it("keeps src/read-models free of composition, app and UI", () => {
    expect(tierViolations("read-models"), "A read model reads tables and domain rules. Move a use case or a writer to src/composition.").toEqual([]);
  });

  it("lets src/read-models import a context's domain and schema only, plus the short list", () => {
    const files = sourceFiles(path.join(SRC, "read-models"));
    expect(files.flatMap((f) => readModelImports(f, readFileSync(f, "utf8"))), "A read model imports a context's domain/ and schema only. Move what needs a use case or a writer to src/composition.").toEqual([]);
    for (const allowed of Object.keys(READ_MODEL_IMPORTS)) expect(files.some((f) => specifiers(readFileSync(f, "utf8")).some((s) => target(f, s) === allowed)), allowed).toBe(true);
  });

  it("flags a read model's import of a use case, a writer or a composition", () => {
    const file = path.join(SRC, "read-models/example.ts");
    const source = [
      'import { leadStatus } from "@/contexts/outreach/domain/lead-status";',
      'import { people } from "@/contexts/people/infrastructure/schema";',
      'import { runs } from "../contexts/conversations/after-reply/infrastructure/follow-ups-schema";',
      'import { deleteDoNotContactTx } from "@/contexts/people/infrastructure/reachability";',
      'import type { LeadActivityDeps } from "@/contexts/outreach/application/read-lead-activity";',
      'import { leadImportDeps } from "@/contexts/people/infrastructure/composition";',
      'import { db } from "@/platform/db/client";',
    ].join("\n");
    expect(readModelImports(file, source)).toEqual([
      "src/read-models/example.ts -> @/contexts/people/infrastructure/reachability",
      "src/read-models/example.ts -> @/contexts/outreach/application/read-lead-activity",
      "src/read-models/example.ts -> @/contexts/people/infrastructure/composition",
    ]);
  });

  it("keeps src/composition free of app, UI, tables and drivers", () => {
    expect(tierViolations("composition"), "Composition wires contexts together. Move the query to the context that owns the table, or to src/read-models.").toEqual([]);
  });

  it("lets src/platform import a context only where the shrink-only list allows it", () => {
    const found: Record<string, string[]> = {};
    for (const file of sourceFiles(path.join(SRC, "platform"))) {
      const hits = [...new Set(specifiers(readFileSync(file, "utf8")).filter((s) => target(file, s)?.startsWith("contexts/")))].sort();
      if (hits.length > 0) found[path.relative(ROOT, file).split(path.sep).join("/")] = hits;
    }
    expect(found, "src/platform sits below the contexts: declare a port here and let the context pass its part in.").toEqual(PLATFORM_CONTEXT_IMPORTS);
  });
});

/**
 * What a context publishes to the contexts above it: its `domain/`, `application/`, schema and composition files
 * (`composition.ts`, `*-composition.ts`), plus the infrastructure modules listed here. The rest of its `infrastructure/`
 * is private, so a context can rename or split a store without touching another context.
 */
const PUBLISHED_INFRASTRUCTURE = new Set([
  // Session readers and the auth handler.
  "identity/infrastructure/auth",
  // A revoke in agent access also ends the app's consent and refresh tokens, which identity owns.
  "identity/infrastructure/mcp-oauth-grants",
  // The Better Auth rows tenancy writes: the first admin, and a removed member's sessions.
  "identity/infrastructure/user-accounts",
  // Credential encryption and live checks, a generic service.
  "integrations/infrastructure/credential-cipher",
  "integrations/infrastructure/credential-verifier",
  // The provider account writer: Settings, Integrations and the LinkedIn page save credentials and config through it.
  "integrations/infrastructure/provider-accounts",
  // The organization read (time zone, name).
  "tenancy/infrastructure/drizzle-organization-store",
  // The channel settings merge: each context saves its own keys through it.
  "tenancy/infrastructure/channel-settings",
  // The audit writer: every context records its organization-level changes through it.
  "tenancy/infrastructure/audit",
  // The member directory: assignee and owner checks and pickers.
  "tenancy/infrastructure/drizzle-member-directory",
  // The agent send policy, which conversations and outreach read inside their send and start transactions.
  "agent-access/infrastructure/mcp-policy-reader",
  // The lead search predicate the enrollment lists filter with.
  "people/infrastructure/queries",
  // Reachability: the read model, and the one writer of do not contact and the suppression list.
  "people/infrastructure/reachability",
  // LinkedIn account limits and disconnects, which conversations' replies hit as campaign sends do.
  "outreach/linkedin/infrastructure/linkedin-account-state",
  // A mailbox a reply found it cannot send from, marked as a campaign send marks it.
  "outreach/email/infrastructure/mailbox-state",
  // People's inbound leads and LinkedIn profile write-back, which conversations and outreach call inside their transactions.
  "people/infrastructure/inbound-leads",
  "people/infrastructure/linkedin-profile",
  // The lead fit writer, which Mia calls inside the transaction that ends its run.
  "people/infrastructure/lead-fit-store",
  // The enrollment outcome writers, which conversations' contact stop runs inside its own transactions.
  "outreach/infrastructure/enrollment-end",
  // Enrollment's gate on a stop request, which the table handoff to a campaign applies too.
]);

/** Context files that import another context's private infrastructure. Keep it empty. A composition is published, so a context may wire from another's. */
const PRIVATE_CROSS_IMPORTS: Record<string, string[]> = {};

/** Another context's private infrastructure modules that `file` imports, as `<context>/.../infrastructure/<module>`. */
export function privateCrossImports(file: string, source: string): string[] {
  const own = path.relative(SRC, file).split(path.sep)[1];
  const found = new Set<string>();
  for (const s of specifiers(source)) {
    const t = target(file, s)?.match(/^contexts\/(([^/]+)\/(?:[^/]+\/)*infrastructure\/(?:[^/]+\/)*([^/]+))$/);
    if (!t || t[2] === own) continue;
    const [, module, , name] = t;
    if (name === "schema" || name === "follow-ups-schema" || /(^|-)composition$/.test(name) || PUBLISHED_INFRASTRUCTURE.has(module)) continue;
    found.add(module);
  }
  return [...found].sort();
}

describe("context interfaces", () => {
  it("imports another context's infrastructure only where it is published or the shrink-only list allows it", () => {
    const found: Record<string, string[]> = {};
    for (const file of sourceFiles(path.join(SRC, "contexts"))) {
      const hits = privateCrossImports(file, readFileSync(file, "utf8"));
      if (hits.length > 0) found[path.relative(ROOT, file).split(path.sep).join("/")] = hits;
    }
    expect(found, "Another context's infrastructure/ is private. Import its domain/, application/, schema or composition file, or publish the module in PUBLISHED_INFRASTRUCTURE with a reason.").toEqual(PRIVATE_CROSS_IMPORTS);
  });

  it("publishes only infrastructure that another context imports", () => {
    const imported = new Set<string>();
    for (const file of sourceFiles(path.join(SRC, "contexts"))) {
      const own = path.relative(SRC, file).split(path.sep)[1];
      for (const s of specifiers(readFileSync(file, "utf8"))) {
        const t = target(file, s)?.match(/^contexts\/(([^/]+)\/.+)$/);
        if (t && t[2] !== own) imported.add(t[1]);
      }
    }
    expect([...PUBLISHED_INFRASTRUCTURE].filter((module) => !imported.has(module)), "No other context imports this module any more. Remove it from PUBLISHED_INFRASTRUCTURE.").toEqual([]);
  });

  it("tells a published module, a composition and a schema from a private module", () => {
    const file = path.join(SRC, "contexts/deals/infrastructure/example.ts");
    const source = [
      'import { leadSearchCondition } from "@/contexts/people/infrastructure/queries";',
      'import { leadDeps } from "@/contexts/people/infrastructure/composition";',
      'import { people } from "@/contexts/people/infrastructure/schema";',
      'import { drizzleLeadStore } from "@/contexts/people/infrastructure/drizzle-lead-store";',
      'import { gateway } from "../../outreach/linkedin/infrastructure/unipile-gateway";',
      'import { own } from "./own-store";',
    ].join("\n");
    expect(privateCrossImports(file, source)).toEqual(["outreach/linkedin/infrastructure/unipile-gateway", "people/infrastructure/drizzle-lead-store"]);
  });
});

/** Model provider SDKs. Only the ai context talks to a model; every feature goes through its `LanguageModel` port. */
const MODEL_SDKS = /^(@anthropic-ai\/|openai$|openai\/|@openrouter\/|@ai-sdk\/|ai$)/;

describe("model providers", () => {
  it("keeps model provider SDKs inside the ai context", () => {
    const outside = [...sourceFiles(SRC)].filter((f) => !path.relative(SRC, f).startsWith(`contexts${path.sep}ai${path.sep}`) && !f.includes(`${path.sep}architecture${path.sep}`));
    const found = outside.flatMap((f) => specifiers(readFileSync(f, "utf8")).filter((s) => MODEL_SDKS.test(s)).map((s) => `${path.relative(ROOT, f)} -> ${s}`));
    expect(found, "Only the ai context talks to a model. Take its `LanguageModel` port as a dependency.").toEqual([]);
  });
});

describe("context dependencies", () => {
  it("places every context in a layer", () => {
    const contexts = readdirSync(path.join(SRC, "contexts")).filter((name) => statSync(path.join(SRC, "contexts", name)).isDirectory());
    expect(contexts.filter((c) => layerOf(c) === -1), "Give the new context a place in LAYERS (context-layers.ts).").toEqual([]);
  });

  it("imports only contexts in lower layers", () => {
    const files = sourceFiles(path.join(SRC, "contexts"));
    expect(files.flatMap((f) => upwardImports(f, readFileSync(f, "utf8"))), "A context imports only lower layers. Declare a port in application/ and bind it in src/composition.").toEqual([]);
  });

  it("flags an import into the same layer or upward", () => {
    const file = path.join(SRC, "contexts/outreach/infrastructure/example.ts");
    const source = [
      'import { receiveInbound } from "@/contexts/conversations/infrastructure/composition";',
      'import type { Role } from "../../tenancy/domain/roles";',
      'import { own } from "./own";',
    ].join("\n");
    expect(upwardImports(file, source)).toEqual(["src/contexts/outreach/infrastructure/example.ts -> @/contexts/conversations/infrastructure/composition"]);
  });

  it("keeps every context free of the composition root, the read models and the UI", () => {
    const files = sourceFiles(path.join(SRC, "contexts"));
    expect(files.flatMap((f) => violations(f, readFileSync(f, "utf8"), CONTEXT_FORBIDDEN)), "A context sits below composition, the read models and the UI. Take the value or a port as an argument.").toEqual([]);
  });

  it("keeps outreach's email and LinkedIn subdomains from importing each other", () => {
    const across = (dir: string, other: string) => sourceFiles(path.join(SRC, "contexts/outreach", dir)).flatMap((f) => violations(f, readFileSync(f, "utf8"), [`contexts/outreach/${other}`]));
    expect([...across("email", "linkedin"), ...across("linkedin", "email")], "Move what both channels share up to src/contexts/outreach.").toEqual([]);
  });

  it("catches an alias, a relative, a dynamic and a type-only import", () => {
    const file = path.join(SRC, "contexts/people/application/example.ts");
    const source = [
      'import { deals } from "@/contexts/deals/application/deals";',
      'import type { Port } from "../../outreach/application/ports";',
      'const root = await import("@/composition/person-lifecycle");',
      'import { activityCondition } from "@/read-models/lead-activity";',
      'export * from "../../deals/domain/deal";',
      'import { ok } from "@/contexts/conversations/infrastructure/person-handling";',
      'import { sql } from "drizzle-orm";',
      'import { callApi } from "@/app/_lib/api-client";',
    ].join("\n");
    expect(upwardImports(file, source)).toEqual([
      "src/contexts/people/application/example.ts -> @/contexts/deals/application/deals",
      "src/contexts/people/application/example.ts -> ../../outreach/application/ports",
      "src/contexts/people/application/example.ts -> ../../deals/domain/deal",
      "src/contexts/people/application/example.ts -> @/contexts/conversations/infrastructure/person-handling",
    ]);
    expect(violations(file, source, CONTEXT_FORBIDDEN)).toEqual([
      "src/contexts/people/application/example.ts -> @/composition/person-lifecycle",
      "src/contexts/people/application/example.ts -> @/read-models/lead-activity",
      "src/contexts/people/application/example.ts -> @/app/_lib/api-client",
    ]);
  });
});
