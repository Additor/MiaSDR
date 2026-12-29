import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { ESLint, Linter } from "eslint";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { productFiles } from "./db-statements";
import { parseSource, walk } from "./source-ast";

/**
 * The lint rules catch what they claim to, in every part of the tree. ESLint replaces the options of a rule when a later
 * block sets it again, so a new block in `eslint.config.mjs` can switch off a restriction it never mentions, and lint stays
 * green. Each case below puts one violation in a file of that tree and expects the rule to report it. Add a case with every
 * new restriction.
 */

const ROOT = path.resolve(__dirname, "../..");

/** Rules that need types. A seeded file is in no TypeScript project, so these are checked in the config alone. */
const TYPED = ["no-floating-promises", "no-misused-promises", "switch-exhaustiveness-check", "no-unnecessary-type-assertion", "no-deprecated"].map((rule) => `@typescript-eslint/${rule}`);

const CLIENT = "src/app/(app)/example.tsx";
const SHELL = "src/components/shell/example.tsx";
const DOMAIN = "src/contexts/people/domain/example.ts";
const APPLICATION = "src/contexts/people/application/example.ts";
const INFRASTRUCTURE = "src/contexts/people/infrastructure/example.ts";
const PLATFORM = "src/platform/jobs/example.ts";
const COMPOSITION = "src/composition/example.ts";
const ROUTE = "src/app/api/example/route.ts";
const SERVER = [DOMAIN, APPLICATION, INFRASTRUCTURE, PLATFORM, COMPOSITION, ROUTE];

/** An effect with `body`, imported by name. */
const effect = (body: string) => `import { useEffect } from "react";\nexport function useX(load: () => Promise<void>, el: Element, on: () => void) {\n  useEffect(() => {\n    ${body}\n  }, [load, el, on]);\n}\n`;

const PRODUCT = [CLIENT, SHELL, DOMAIN, APPLICATION, INFRASTRUCTURE, PLATFORM, COMPOSITION];

const importing = (source: string) => `import { x } from "${source}";\nexport const y = x;\n`;

/** What the case seeds, the rule that reports it, and the files it is not allowed in. */
const CASES: Array<{ name: string; code: string; rule: string; files: string[] }> = [
  { name: "a cast through unknown", code: "export const f = (v: string) => v as unknown as number;\n", rule: "no-restricted-syntax", files: PRODUCT },
  { name: "a cast to never", code: "export const f = (v: string) => v as never;\n", rule: "no-restricted-syntax", files: PRODUCT },
  { name: "any", code: "export const f = (v: any) => v;\n", rule: "@typescript-eslint/no-explicit-any", files: PRODUCT },
  { name: "Base UI outside the kit", code: importing("@base-ui/react/dialog"), rule: "no-restricted-imports", files: PRODUCT },
  { name: "a query in the UI", code: importing("drizzle-orm"), rule: "no-restricted-imports", files: [CLIENT, SHELL, "src/app/api/example/route.ts"] },
  { name: "the database client in the UI", code: importing("@/platform/db/client"), rule: "no-restricted-imports", files: [CLIENT, SHELL] },
  { name: "the UI below the UI", code: importing("@/app/_lib/api"), rule: "no-restricted-imports", files: [DOMAIN, APPLICATION, INFRASTRUCTURE, PLATFORM] },
  { name: "infrastructure in domain or application", code: importing("../infrastructure/store"), rule: "no-restricted-imports", files: [DOMAIN, APPLICATION] },
  { name: "the application layer in domain", code: importing("../application/ports"), rule: "no-restricted-imports", files: [DOMAIN] },
  { name: "platform code in domain", code: importing("@/platform/db/errors"), rule: "no-restricted-imports", files: [DOMAIN] },
  { name: "the database client in application", code: importing("@/platform/db/client"), rule: "no-restricted-imports", files: [APPLICATION] },
  { name: "the clock in domain", code: "export const f = () => new Date();\n", rule: "no-restricted-syntax", files: [DOMAIN] },
  { name: "Date.now in domain", code: "export const f = () => Date.now();\n", rule: "no-restricted-syntax", files: [DOMAIN] },
  { name: "chance in domain", code: "export const f = () => Math.random();\n", rule: "no-restricted-syntax", files: [DOMAIN] },
  { name: "the environment in domain", code: "export const f = () => process.env.HOME;\n", rule: "no-restricted-globals", files: [DOMAIN] },
  { name: "a timer in the UI", code: "export const f = () => setTimeout(() => {}, 0);\n", rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "a window timer in the UI", code: "export const f = () => window.setInterval(() => {}, 5);\n", rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "a window event in the UI", code: 'export const f = () => window.dispatchEvent(new CustomEvent("x"));\n', rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "a timer kept under another name", code: "const later = setTimeout;\nexport const f = () => later(() => {}, 0);\n", rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "a timer by its string name", code: 'export const f = () => window["setTimeout"](() => {}, 0);\n', rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "an idle callback in the UI", code: "export const f = () => requestIdleCallback(() => {});\n", rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "a request in an effect", code: 'import { useEffect } from "react";\nimport { callApi } from "@/app/_lib/api-client";\nexport function useX(id: string) {\n  useEffect(() => {\n    void callApi(`/api/x/${id}`, "GET");\n  }, [id]);\n}\n', rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "a session read in an effect", code: 'import { useEffect } from "react";\nimport { authClient } from "@/contexts/identity/infrastructure/auth-client";\nexport function useX() {\n  useEffect(() => {\n    void authClient.getSession();\n  }, []);\n}\n', rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "an effect with no dependency list", code: 'import { useEffect, useRef } from "react";\nexport function useX(a: number) {\n  const latest = useRef(a);\n  useEffect(() => {\n    latest.current = a;\n  });\n}\n', rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "crypto.randomUUID in the browser", code: "export const f = () => crypto.randomUUID();\n", rule: "no-restricted-syntax", files: [CLIENT, SHELL, "src/app/_lib/example.ts"] },
  { name: "a server action", code: '"use server";\nexport async function save() {}\n', rule: "no-restricted-syntax", files: PRODUCT },
  { name: "a day in milliseconds", code: "export const f = (at: Date) => at.getTime() + 24 * 60 * 60 * 1000;\n", rule: "local/day-ms", files: PRODUCT },
  { name: "a day in milliseconds as a number", code: "export const DAY = 86_400_000;\n", rule: "no-restricted-syntax", files: PRODUCT },
  { name: "a zone clock of its own", code: 'export const f = (timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone });\n', rule: "no-restricted-syntax", files: PRODUCT },
  { name: "a raw fetch", code: "export const f = (url: string) => fetch(url);\n", rule: "no-restricted-syntax", files: [...SERVER, "src/read-models/example.ts", "src/shared/example.ts"] },
  { name: "a raw fetch under another name", code: "export const f = (given?: typeof fetch) => given ?? fetch;\n", rule: "no-restricted-syntax", files: [INFRASTRUCTURE] },
  { name: "a random id from node:crypto in domain", code: 'import { randomUUID } from "node:crypto";\nexport const f = () => randomUUID();\n', rule: "no-restricted-imports", files: [DOMAIN] },
  { name: "the environment module in domain", code: importing("@/shared/env"), rule: "no-restricted-imports", files: [DOMAIN] },
  { name: "the outbound pause in domain", code: importing("@/shared/outbound-pause"), rule: "no-restricted-imports", files: [DOMAIN] },
  { name: "node:process in domain", code: importing("node:process"), rule: "no-restricted-imports", files: [DOMAIN] },
  { name: "a file read in domain", code: 'import { readFileSync } from "node:fs";\nexport const f = (file: string) => readFileSync(file);\n', rule: "no-restricted-imports", files: [DOMAIN] },
  { name: "a renderer in domain", code: importing("react-dom/server"), rule: "no-restricted-imports", files: [DOMAIN] },
  { name: "process taken apart in domain", code: "const { env } = process;\nexport const f = () => env.HOME;\n", rule: "no-restricted-globals", files: [DOMAIN] },
  { name: "the monotonic clock in domain", code: "export const f = () => performance.now();\n", rule: "no-restricted-globals", files: [DOMAIN] },
  { name: "Date called as a function in domain", code: "export const f = () => Date();\n", rule: "no-restricted-syntax", files: [DOMAIN] },
  { name: "a copied UUID pattern", code: "const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;\nexport const f = (id: string) => UUID.test(id);\n", rule: "no-restricted-syntax", files: [...PRODUCT, "src/app/api/example/route.ts"] },
  { name: "a copied LIKE escape", code: "export const f = (q: string) => q.replace(/[\\\\%_]/g, (c) => `\\\\${c}`);\n", rule: "no-restricted-syntax", files: PRODUCT },
  { name: "a plural by hand", code: 'export const f = (n: number) => `${n} lead${n === 1 ? "" : "s"}`;\n', rule: "local/counted-noun", files: PRODUCT },
  { name: "the raw message of an error on the server", code: "export const f = (error: unknown) => (error instanceof Error ? error.message : String(error));\n", rule: "no-restricted-syntax", files: [DOMAIN, APPLICATION, INFRASTRUCTURE, PLATFORM, COMPOSITION, "src/app/api/example/route.ts", "src/shared/example.ts"] },
  { name: "a non-null assertion", code: "export const f = (m: Map<string, number>) => m.get(\"a\")!;\n", rule: "@typescript-eslint/no-non-null-assertion", files: PRODUCT },
  { name: "a request in React.useEffect", code: 'import * as React from "react";\nimport { callApi } from "@/app/_lib/api-client";\nexport function useX() {\n  React.useEffect(() => {\n    void callApi("/api/x", "GET");\n  }, []);\n}\n', rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "React.useEffect with no dependency list", code: 'import * as React from "react";\nexport function useX(on: () => void) {\n  React.useEffect(() => on());\n}\n', rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "a request in an effect through a helper", code: effect("void load();"), rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "a chained promise in an effect", code: effect("load().then(on, on);"), rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "an async function in an effect", code: effect("const run = async () => { await load(); };\n    on();\n    run().catch(on);"), rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "a listener with no cleanup", code: effect('window.addEventListener("resize", on);'), rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "a listener whose cleanup removes nothing", code: effect('window.addEventListener("resize", on);\n    return () => on();'), rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "a listener removed outside the cleanup", code: effect('window.removeEventListener("resize", on);\n    window.addEventListener("resize", on);'), rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "an observer with no cleanup", code: effect("new ResizeObserver(on).observe(el);"), rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "an observer made elsewhere with no cleanup", code: "import { useEffect } from \"react\";\nexport function useX(seen: IntersectionObserver, el: Element) {\n  useEffect(() => {\n    seen.observe(el);\n  }, [seen, el]);\n}\n", rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "an async function an effect hands on", code: "import { useEffect } from \"react\";\nexport function useX(track: (run: () => Promise<void>) => void) {\n  useEffect(() => {\n    track(async () => {});\n  }, [track]);\n}\n", rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "an event stream with no cleanup", code: effect('new EventSource("/api/x").onmessage = on;'), rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "a channel with no cleanup", code: 'import { useEffect } from "react";\nimport { channel } from "./channel";\nexport function useX(on: () => void) {\n  useEffect(() => {\n    channel.listen(on);\n  }, [on]);\n}\n', rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "the environment outside env()", code: "export const f = () => process.env.HOME;\n", rule: "no-restricted-syntax", files: [CLIENT, SHELL, APPLICATION, INFRASTRUCTURE, PLATFORM, COMPOSITION, ROUTE] },
  { name: "a secret compared with ===", code: "export const f = (given: string, secret: string) => given === secret;\n", rule: "no-restricted-syntax", files: [...SERVER, "src/shared/example.ts"] },
  { name: "a stored token compared with !==", code: "export const f = (given: string, row: { inviteToken: string }) => row.inviteToken !== given;\n", rule: "no-restricted-syntax", files: [INFRASTRUCTURE, ROUTE] },
  { name: "a bearer header compared with ===", code: 'export const f = (request: Request, wanted: string) => request.headers.get("authorization") === wanted;\n', rule: "no-restricted-syntax", files: [ROUTE] },
  { name: "a second constant-time compare", code: 'import { timingSafeEqual } from "node:crypto";\nexport const f = (a: Buffer, b: Buffer) => timingSafeEqual(a, b);\n', rule: "no-restricted-syntax", files: PRODUCT },
  { name: "a count the scans do not read", code: "export const f = (db: { $count: (t: unknown) => number }, t: unknown) => db.$count(t);\n", rule: "no-restricted-syntax", files: [INFRASTRUCTURE, PLATFORM] },
  { name: "window.confirm", code: 'export const f = () => window.confirm("Sure?");\n', rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "confirm", code: 'export const f = () => confirm("Sure?");\n', rule: "no-restricted-globals", files: [CLIENT, SHELL] },
  { name: "a branch on the words of an error", code: 'export const f = (result: { error: string | null }) => result.error === "Not found.";\n', rule: "no-restricted-syntax", files: [CLIENT, SHELL] },
  { name: "a search in the words of an error", code: 'export const f = (issue: { message: string }) => issue.message.includes("goal");\n', rule: "no-restricted-syntax", files: [CLIENT] },
  { name: "a missing effect dependency", code: 'import { useEffect } from "react";\nexport function useX(a: number) {\n  useEffect(() => console.log(a), []);\n}\n', rule: "react-hooks/exhaustive-deps", files: [CLIENT, SHELL] },
  { name: "a day in milliseconds by another product", code: "export const f = (n: number) => n * 24 * 3600 * 1000;\n", rule: "local/day-ms", files: PRODUCT },
  { name: "a day from the milliseconds up", code: "export const DAY = 1000 * 60 * 60 * 24;\n", rule: "local/day-ms", files: PRODUCT },
  { name: "a plural with the test turned around", code: 'export const f = (n: number) => `${n} ${n !== 1 ? "deals" : "deal"}`;\n', rule: "local/counted-noun", files: PRODUCT },
  { name: "a number spelled for one", code: 'export const f = (n: number) => (n === 1 ? "1 reply" : `${n} replies`);\n', rule: "local/counted-noun", files: [CLIENT, DOMAIN] },
  { name: "a noun after its number", code: "export const f = (n: number, a: string, b: string) => `${n} ${n === 1 ? a : b}`;\n", rule: "local/counted-noun", files: [CLIENT, DOMAIN] },
  { name: "a grouped number by hand", code: 'export const f = (n: number) => n.toLocaleString("en-US");\n', rule: "no-restricted-syntax", files: PRODUCT },
  { name: "a wildcard search by hand", code: "export const f = (q: string) => `%${q}%`;\n", rule: "no-restricted-syntax", files: PRODUCT },
  { name: "a JSON round trip", code: "export const f = (v: object) => JSON.parse(JSON.stringify(v));\n", rule: "no-restricted-syntax", files: PRODUCT },
  { name: "raw text in a statement", code: 'import { sql } from "drizzle-orm";\nexport const f = (name: string) => sql.raw(name);\n', rule: "no-restricted-syntax", files: [INFRASTRUCTURE, PLATFORM] },
  { name: "an advisory lock of its own", code: 'import { sql } from "drizzle-orm";\nexport const f = (key: number) => sql`select pg_advisory_xact_lock(${key})`;\n', rule: "no-restricted-syntax", files: [INFRASTRUCTURE, PLATFORM] },
  { name: "a transaction typed as any handle", code: 'import type { DbHandle } from "@/platform/db/client";\nexport const f = (tx: DbHandle) => tx;\n', rule: "no-restricted-syntax", files: [INFRASTRUCTURE, PLATFORM] },
  { name: "rows with no named columns", code: 'import { rowsOf } from "@/platform/db/sql-values";\nexport const f = (r: unknown) => rowsOf<Record<string, unknown>>(r);\n', rule: "no-restricted-syntax", files: [INFRASTRUCTURE, PLATFORM] },
  { name: "the message of an error returned early", code: 'export function f(error: unknown) {\n  if (error instanceof Error) return error.message;\n  return "";\n}\n', rule: "no-restricted-syntax", files: [INFRASTRUCTURE, ROUTE] },
  { name: "the message of a cast error", code: "export const f = (error: unknown) => (error as Error).message;\n", rule: "no-restricted-syntax", files: [INFRASTRUCTURE, ROUTE] },
  { name: "the environment by its string name", code: 'export const f = () => process["env"].HOME;\n', rule: "no-restricted-syntax", files: [APPLICATION, INFRASTRUCTURE, CLIENT] },
  { name: "the environment taken apart", code: "const { env } = process;\nexport const f = () => env.HOME;\n", rule: "no-restricted-syntax", files: [APPLICATION, INFRASTRUCTURE] },
  { name: "a stored hash compared with ===", code: "export const f = (given: string, tokenHash: string) => given === tokenHash;\n", rule: "no-restricted-syntax", files: [INFRASTRUCTURE, ROUTE] },
  { name: "a date in the reader's zone", code: 'export const f = (at: Date) => at.toLocaleDateString("en-US");\n', rule: "no-restricted-syntax", files: PRODUCT },
  { name: "a wait for a quiet network", code: 'import { test } from "@playwright/test";\ntest("x", async ({ page }) => {\n  await page.waitForLoadState("networkidle");\n});\n', rule: "no-restricted-syntax", files: ["e2e/01-example.spec.ts"] },
  { name: "a wait for time", code: 'import { test } from "@playwright/test";\ntest("x", async ({ page }) => {\n  await page.waitForTimeout(500);\n});\n', rule: "no-restricted-syntax", files: ["e2e/01-example.spec.ts"] },
  { name: "a forced click", code: 'import { test } from "@playwright/test";\ntest("x", async ({ page }) => {\n  await page.getByRole("button").click({ force: true });\n});\n', rule: "no-restricted-syntax", files: ["e2e/01-example.spec.ts"] },
];

/** Code the rules must leave alone, so a fix for a hole does not outlaw the right way. */
const ALLOWED: Array<{ name: string; file: string; code: string }> = [
  { name: "a date from an argument in domain", file: DOMAIN, code: "export const f = (at: string) => new Date(at);\n" },
  { name: "a platform type in application", file: APPLICATION, code: 'import type { DbHandle } from "@/platform/db/client";\nexport type H = DbHandle;\n' },
  { name: "a timer in the timer helper", file: "src/app/_lib/polling.ts", code: "export const f = () => setTimeout(() => {}, 0);\n" },
  { name: "a hash in domain", file: DOMAIN, code: 'import { createHash } from "node:crypto";\nexport const f = (text: string) => createHash("sha256").update(text).digest("hex");\n' },
  { name: "randomUUID in a route handler", file: "src/app/api/example/route.ts", code: 'import { randomUUID } from "node:crypto";\nexport const f = () => randomUUID();\n' },
  { name: "a fetch option passed on", file: INFRASTRUCTURE, code: "export const f = (options: { fetch?: typeof fetch }) => options.fetch;\n" },
  { name: "a listener with its cleanup", file: CLIENT, code: effect('window.addEventListener("resize", on);\n    return () => window.removeEventListener("resize", on);') },
  { name: "an observer with its cleanup", file: CLIENT, code: effect("const observer = new ResizeObserver(on);\n    observer.observe(el);\n    return () => observer.disconnect();") },
  { name: "a function of the file named confirm", file: CLIENT, code: "const confirm = () => 1;\nexport const f = () => confirm();\n" },
  { name: "a secret that is missing", file: ROUTE, code: "export const f = (secret: string | undefined) => secret === undefined;\n" },
  { name: "a double cast in a test", file: "src/contexts/people/domain/example.test.ts", code: "export const f = (v: string) => v as unknown as number;\n" },
];

describe("lint rules", () => {
  let eslint: ESLint;
  beforeAll(() => {
    const untyped: Linter.Config = {
      files: ["src/**/*.{ts,tsx}"],
      languageOptions: { parserOptions: { projectService: false } },
      rules: Object.fromEntries(TYPED.map((rule) => [rule, "off"])),
    };
    eslint = new ESLint({ cwd: ROOT, overrideConfig: untyped });
  });

  const errors = async (file: string, code: string) => {
    const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
    return result.messages.filter((m) => m.severity === 2);
  };

  it.each(CASES.flatMap(({ files, ...seed }) => files.map((file) => ({ ...seed, file }))))("reports $name in $file", async ({ file, code, rule }) => {
    expect((await errors(file, code)).map((m) => m.ruleId ?? m.message)).toContain(rule);
  });

  it("seeds every restriction: each selector alone reports one of the cases", async () => {
    const restrictions = new Map<string, string>();
    let parser: Linter.Parser | undefined;
    for (const file of [...PRODUCT, ROUTE, "src/shared/example.ts"]) {
      const { rules, languageOptions } = (await eslint.calculateConfigForFile(path.join(ROOT, file))) as { languageOptions: { parser: Linter.Parser }; rules: Record<string, [number, ...Array<{ selector: string; message: string }>]> };
      parser = languageOptions.parser;
      for (const { selector, message } of rules["no-restricted-syntax"].slice(1) as Array<{ selector: string; message: string }>) restrictions.set(selector, message);
    }
    expect(restrictions.size).toBeGreaterThan(20);
    const linter = new Linter();
    const reports = (selector: string, code: string) =>
      linter.verify(code, { files: ["**/*.ts"], languageOptions: { parser }, rules: { "no-restricted-syntax": ["error", selector] } }, "example.ts").some((m) => m.ruleId === "no-restricted-syntax");
    const unseeded = [...restrictions].filter(([selector]) => !CASES.some(({ code }) => reports(selector, code))).map(([selector, message]) => `${selector} (${message})`);
    expect(unseeded, "Add a case to CASES that only this restriction reports. If one is there, the selector does not match it.").toEqual([]);
  });

  it.each(ALLOWED)("allows $name", async ({ file, code }) => {
    expect(await errors(file, code), "This is the right way, so a rule must not report it. Narrow the selector in eslint.config.mjs.").toEqual([]);
  });

  it.each(PRODUCT)("runs the rules that need types on %s", async (file) => {
    const config = (await new ESLint({ cwd: ROOT }).calculateConfigForFile(path.join(ROOT, file))) as { rules: Record<string, [number, ...unknown[]]> };
    for (const rule of TYPED) expect(config.rules[rule]?.[0], rule).toBe(2);
  });
});

describe("eslint-disable comments", () => {
  it("say why, after `--`", () => {
    const bare = productFiles().flatMap((file) =>
      readFileSync(path.join(ROOT, "src", file), "utf8")
        .split("\n")
        .flatMap((line, index) => (/eslint-disable/.test(line) && !/eslint-disable(?:-next-line|-line)? [\w@/, -]+? -- \S.{9,}/.test(line) ? [`src/${file}:${index + 1}`] : [])),
    );
    expect(bare, "Follow the rule's message first. When the rule is wrong here, name the rule and give the reason: `// eslint-disable-next-line <rule> -- <why>`.").toEqual([]);
  });
});

describe("architecture tests", () => {
  /** Assertions on what a scan of the repository found, compared with nothing or with a list of exceptions, that say nothing when they fail. A call that hands the scan a sample is no scan. */
  const silentScans = (name: string, text: string) => {
    const found: string[] = [];
    const ast = parseSource(name, text);
    walk(ast, (node) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || !/^(?:toEqual|toStrictEqual|toBe|toHaveLength)$/.test(node.expression.name.text)) return;
      const call = node.expression.expression;
      if (!ts.isCallExpression(call) || call.expression.getText() !== "expect" || call.arguments.length !== 1) return;
      const wanted = node.arguments[0]?.getText() ?? "";
      const nothing = /^(?:\[\]|\{\})$/.test(wanted) || (wanted === "0" && node.expression.name.text === "toHaveLength");
      let exceptions = false;
      for (const argument of node.arguments) walk(argument, (n) => (exceptions ||= ts.isIdentifier(n) && /^[A-Z][A-Z_]{2,}$/.test(n.text)));
      let sample = false;
      walk(call.arguments[0], (n) => {
        if ((ts.isStringLiteral(n) && /[\s(/]/.test(n.text)) || ts.isTemplateLiteral(n) || ts.isObjectLiteralExpression(n)) sample = true;
      });
      if ((nothing || exceptions) && !sample) found.push(`${name}:${ast.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    });
    return found;
  };

  it("name the way out when a scan of the repository fails", () => {
    const silent = readdirSync(__dirname, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".test.ts"))
      .flatMap((name) => silentScans(name, readFileSync(path.join(__dirname, name), "utf8")));
    expect(silent, "Pass a second argument to `expect` that says what to do instead. The next reader sees only the failure.").toEqual([]);
  });

  it("are read in every form a scan is compared in", () => {
    for (const line of ["expect(found).toEqual([]);", "expect(hits(CAPS)).toEqual([]);", "expect(found.sort()).toEqual(Object.keys(ALLOWED).sort());", "expect(writers).toEqual([SETUP_STORE]);", "expect(byFile).toEqual({});", "expect(files.filter((f) => isBad(f))).toHaveLength(0);"])
      expect(silentScans("a.test.ts", line), line).toEqual(["a.test.ts:1"]);
    for (const line of ['expect(found, "Do this instead.").toEqual([]);', 'expect(scan("const a = 1;")).toEqual([]);', 'expect(names).toEqual(["a"]);']) expect(silentScans("a.test.ts", line), line).toEqual([]);
  });
});
