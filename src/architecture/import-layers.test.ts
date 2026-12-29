import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { productFiles } from "./db-statements";
import { disk, parseSource, resolveSource, walk, type SourceReader } from "./source-ast";

/**
 * The layer rules on what an import reaches, not on how it is spelled. ESLint reports the usual spelling while you type;
 * this test resolves the path first, so a relative path, `import()`, a re-export and `import * as` count alike.
 */

const ROOT = path.resolve(__dirname, "../..");

/** Folders and files directly under src. A new one belongs to no rule until it stands here and in the tier tests. */
const TIERS = ["app", "architecture", "components", "composition", "contexts", "instrumentation.ts", "platform", "proxy.test.ts", "proxy.ts", "read-models", "shared", "test-support"];
const LAYERS = ["application", "domain", "infrastructure"];
/** Contexts split into subdomains, each with the same layers. */
const SUBDOMAINS: Record<string, string[]> = {
  conversations: ["actions", "after-reply", "ai", "stopping"],
  grid: ["enrichment"],
  outreach: ["email", "linkedin"],
};
/** Route files outside src/app/api. The route matrix calls the ones inside it with every role and organization. */
const ROUTES_OUTSIDE_API: Record<string, string> = {
  "app/.well-known/oauth-authorization-server/route.ts": "OAuth metadata, public by specification.",
  "app/.well-known/oauth-authorization-server/api/auth/route.ts": "OAuth metadata, public by specification.",
  "app/.well-known/oauth-protected-resource/route.ts": "OAuth metadata, public by specification.",
  "app/.well-known/oauth-protected-resource/api/mcp/route.ts": "OAuth metadata, public by specification.",
};

interface Import {
  specifier: string;
  typeOnly: boolean;
  /** Path under src without its extension (`contexts/people/domain/lead`), or null for a package. */
  target: string | null;
}

export function importsOf(file: string, reader: SourceReader): Import[] {
  const found: Import[] = [];
  const add = (specifier: string, typeOnly: boolean) => {
    const resolved = resolveSource(file, specifier, reader);
    const written = specifier.startsWith("@/") ? specifier.slice(2) : specifier.startsWith(".") ? path.posix.join(path.posix.dirname(file), specifier).replace(/^src\//, "") : null;
    found.push({ specifier, typeOnly, target: resolved ? resolved.replace(/^src\//, "").replace(/(?:\/index)?\.tsx?$/, "") : written });
  };
  walk(parseSource(file, reader.read(file)), (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const named = node.importClause?.namedBindings;
      const inline = named !== undefined && ts.isNamedImports(named) && named.elements.length > 0 && !node.importClause?.name && named.elements.every((e) => e.isTypeOnly);
      add(node.moduleSpecifier.text, node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword || inline);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) add(node.moduleSpecifier.text, node.isTypeOnly);
    else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0]) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require")) add(node.arguments[0].text, false);
  });
  return found;
}

const DRIVER = /^(?:drizzle-orm|postgres)(?:\/|$)/;
const FRAMEWORK = /^(?:next|react|react-dom)(?:\/|$)/;
const layerIn = (target: string) => /^contexts\/(?:[^/]+\/)+?(domain|application|infrastructure)(?:\/|$)/.exec(target)?.[1];
/** Shared modules that read the environment. */
const IMPURE_SHARED = /^shared\/(?:env|outbound-pause|test-route-gate)$/;
/** Platform modules application/ and the UI may run: error helpers, plain date rules and the credential check port, no database. */
const PORTABLE_PLATFORM = /^platform\/(?:db\/errors|jobs\/local-day|credentials\/verify)$/;
const UI_PLATFORM_DB = /^platform\/db\/(?:ping|migration-status)$/;
/** The fake provider's seed route, which answers only in a test build and writes rows a real sign-up or connect writes. */
const SEEDS_ROWS = "app/api/webhooks/dev-fakes/route.ts";

/** Why `file` (under src) may not import this, with the way out, or null. */
function refusal(file: string, { specifier, target, typeOnly }: Import): string | null {
  const layer = layerIn(file);
  if (layer === "domain") {
    if (target === null) return DRIVER.test(specifier) || FRAMEWORK.test(specifier) || /^(?:node:)?process$/.test(specifier) ? "domain/ is pure: pass the value in as an argument" : null;
    if (IMPURE_SHARED.test(target)) return "domain/ is pure: pass the setting in as an argument";
    return target.startsWith("shared/") || layerIn(target) === "domain" ? null : "domain/ imports only domain/ and src/shared: pass the value in, or move the code to application/";
  }
  if (layer === "application") {
    if (target === null) return DRIVER.test(specifier) || FRAMEWORK.test(specifier) ? "application/ declares a port; infrastructure/ holds the driver" : null;
    if (layerIn(target) === "infrastructure") return "application/ declares a port, and the composition file passes the implementation in";
    return target.startsWith("platform/") && !typeOnly && !PORTABLE_PLATFORM.test(target) ? "application/ takes the database and job slots through ports; import platform types only" : null;
  }
  if (/^(?:app|components)\//.test(file) && file !== SEEDS_ROWS && !typeOnly) {
    if (target === null ? DRIVER.test(specifier) : target.startsWith("platform/db/") && !UI_PLATFORM_DB.test(target)) return "pages and routes hold no queries: read through the context's composition file or src/read-models";
  }
  return null;
}

const refusals = (file: string, reader: SourceReader = disk) =>
  importsOf(`src/${file}`, reader).flatMap((found) => {
    const why = refusal(file, found);
    return why ? [`src/${file} -> ${found.specifier}: ${why}`] : [];
  });

describe("import layers", () => {
  it("holds in every source file", () => {
    expect(productFiles().flatMap((file) => refusals(file)), "Each line says the way out after the import.").toEqual([]);
  }, 60_000);

  it("catches a relative path, a dynamic import, a re-export and a namespace import, and lets types and ports pass", () => {
    const sample: Record<string, string> = {
      "src/contexts/people/domain/a.ts": 'import * as s from "../infrastructure/schema";\nexport { env } from "../../../shared/env";\nconst db = await import("../../../platform/db/client");\nimport { createHash } from "node:crypto";\nimport type { Row } from "../application/ports";',
      "src/contexts/people/application/b.ts": 'export * from "../infrastructure/schema";\nconst { db } = await import("../../../platform/db/client");\nimport type { DbTx } from "@/platform/db/client";\nimport { violatedConstraint } from "../../../platform/db/errors";',
      "src/app/(app)/c.tsx": 'import { db } from "../../platform/db/client";\nimport type { DbTx } from "@/platform/db/client";\nconst { eq } = await import("drizzle-orm");',
    };
    const reader: SourceReader = { read: (file) => sample[file] ?? disk.read(file), exists: (file) => file in sample || disk.exists(file) };
    const caught = (file: string) => refusals(file, reader).map((line) => line.split(" -> ")[1].split(": ")[0]);
    expect(caught("contexts/people/domain/a.ts")).toEqual(["../infrastructure/schema", "../../../shared/env", "../../../platform/db/client", "../application/ports"]);
    expect(caught("contexts/people/application/b.ts")).toEqual(["../infrastructure/schema", "../../../platform/db/client"]);
    expect(caught("app/(app)/c.tsx")).toEqual(["../../platform/db/client", "drizzle-orm"]);
  });
});

describe("folders", () => {
  const visible = (dir: string) => readdirSync(path.join(ROOT, "src", dir)).filter((name) => !name.startsWith("."));

  it("keeps src to the known tiers", () => {
    expect(visible("").sort(), "Put the code in an existing tier (CONTRIBUTING.md says which). A real new tier needs its rules in context-dependencies.test.ts first.").toEqual(TIERS);
  });

  it("keeps a context to its three layers and its named subdomains", () => {
    const unknown: string[] = [];
    for (const context of visible("contexts")) {
      const subdomains = SUBDOMAINS[context] ?? [];
      for (const name of visible(`contexts/${context}`)) if (![...LAYERS, ...subdomains, "README.md"].includes(name)) unknown.push(`src/contexts/${context}/${name}`);
      for (const sub of subdomains) for (const name of visible(`contexts/${context}/${sub}`)) if (![...LAYERS, "README.md"].includes(name)) unknown.push(`src/contexts/${context}/${sub}/${name}`);
    }
    expect(unknown, "No layer rule covers this folder. Use domain/, application/ or infrastructure/, or name the subdomain in SUBDOMAINS.").toEqual([]);
  });

  it("keeps route handlers under src/app/api, where the route matrix checks who may call them", () => {
    const outside = productFiles().filter((file) => /^app\/(?!api\/).*route\.tsx?$/.test(file));
    expect(outside, "Move the handler under src/app/api and wrap it in `withActor` or `withAdmin`.").toEqual(Object.keys(ROUTES_OUTSIDE_API).sort());
    expect(existsSync(path.join(ROOT, "src/pages")) || existsSync(path.join(ROOT, "pages"))).toBe(false);
  });
});
