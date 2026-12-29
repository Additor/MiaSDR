import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { tableCatalog } from "./db-statements";
import { parseSource } from "./source-ast";

/**
 * A name in backticks, in a document, a comment or a lint message, is a name in the code. A rename that leaves the prose behind sends the
 * next reader, or the next agent, after a function that is gone. This test reads every tracked document and comment and
 * looks up each identifier, file, API path and job name it quotes. The rules of `docs-links.test.ts` cover Markdown links.
 */

const ROOT = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/** Names that belong to something else: Postgres, a vendor, a package, or a pattern the sentence spells out. */
const EXTERNAL = new Set([
  "pg_upgrade", "CONCURRENTLY", "TRUNCATE", "RESTRICT", "deadlock_timeout",
  "disableServiceAccountKeyCreation", // A Google Cloud organization policy.
  "Caddyfile", // The operator writes one.
  "/api/credits", // Findymail's.
  "./secrets/google-service-account.json", // The operator's file, never tracked.
  "useChat", // The AI SDK hook the chat does without.
  "originValidationResponse", // A helper of the MCP SDK.
  "previous_", "proposed_", "_user_idx", "_account_idx", // Prefixes and suffixes of several names.
  "API_KEY_FOR_TEST", // A placeholder in the enrichment guide.
]);

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 })
  .split("\n")
  .filter((file) => file && existsSync(path.join(ROOT, file)));
/** The changelog tells the past, so it may name what is gone. This file names the exceptions. */
const documents = files.filter((file) => file.endsWith(".md") && !/CHANGELOG|LICENSE/.test(file));
const code = files.filter((file) => /\.(?:tsx?|mjs|cjs|json|sql|ya?ml|sh|css)$|Dockerfile$|\.env\.example$/.test(file) && !/drizzle\/meta\/|pnpm-lock|docs-names\.test\.ts$/.test(file));

interface Passage {
  file: string;
  line: number;
  text: string;
}

/** Splits a script into its code and its comments. */
function withoutComments(file: string, text: string): { code: string; comments: Passage[] } {
  const source = parseSource(file, text);
  const ranges = new Map<number, number>();
  const visit = (node: ts.Node) => {
    for (const range of [...(ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []), ...(ts.getTrailingCommentRanges(text, node.getEnd()) ?? [])]) ranges.set(range.pos, range.end);
    node.getChildren(source).forEach(visit);
  };
  visit(source);
  let kept = "";
  let at = 0;
  const comments: Passage[] = [];
  for (const [pos, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    kept += `${text.slice(at, pos)} `;
    at = end;
    comments.push({ file, line: source.getLineAndCharacterOfPosition(pos).line + 1, text: text.slice(pos, end) });
  }
  return { code: kept + text.slice(at), comments };
}

const words = new Set<string>();
const strings = new Set<string>();
const passages: Passage[] = documents.map((file) => ({ file, line: 1, text: read(file).replace(/```[\s\S]*?```/g, (block) => block.replace(/[^\n]/g, " ")) }));
for (const file of code) {
  const text = read(file);
  const split = /\.(?:tsx?|mjs|cjs)$/.test(file) ? withoutComments(file, text) : { code: text, comments: [] };
  passages.push(...split.comments);
  // The way out that a lint rule or an architecture test names is prose too, and its own words prove nothing.
  if (file === "eslint.config.mjs" || /^src\/architecture\/.*\.test\.ts$/.test(file)) {
    split.code = split.code.replace(/(message: |, )"((?:[^"\\\n]|\\.)*`(?:[^"\\\n]|\\.)*)"(?=,?\s*\}|\)\.to)/g, (_, before: string, message: string) => {
      passages.push({ file, line: 1, text: message });
      return before;
    });
  }
  for (const [word] of split.code.matchAll(/[A-Za-z_]\w*/g)) words.add(word);
  for (const [, quoted] of split.code.matchAll(/["'`]([a-z]+(?:\.[a-z-]+)+)["'`]/g)) strings.add(quoted);
}

const routes = files.filter((file) => /^src\/app\/.*\/route\.ts$/.test(file)).map((file) => file.slice("src/app".length, -"/route.ts".length).split("/"));
/** Whether a route handles `url`, or lives under it: `:id`, `[id]`, `<id>`, `...` and `*` stand for any part, and a catch-all route handles what is below it. */
const routeExists = (url: string) => {
  const parts = url.replace(/[?#].*$/, "").replace(/\/$/, "").split("/");
  return routes.some((route) => parts.every((part, i) => /^(?::|\[|<|\{|\$|\*|…|\.\.\.)/.test(part) || route[i] === part || (route[i]?.startsWith("[") && /\d/.test(part))) || route.some((part, i) => part.startsWith("[...") && route.slice(0, i).every((p, j) => p === parts[j])));
};

/** What is wrong with a quoted name, or null. */
function missing(quoted: string, from = ""): string | null {
  if (EXTERNAL.has(quoted.replace(/^GET /, ""))) return null;
  const api = /^(?:(?:GET|POST|PUT|PATCH|DELETE)(?:\/[A-Z]+)* )?(\/api\/[^\s]*)$/.exec(quoted);
  // `/api/v1/…` is a provider's: the app has no versioned routes.
  if (api && /^\/api\/v\d/.test(api[1])) return null;
  if (api) return routeExists(api[1]) ? null : `no route answers ${api[1]}`;
  if (/^\.\.?\/.*\.\w+$/.test(quoted)) return files.includes(path.posix.join(path.posix.dirname(from), quoted)) ? null : `no file ${quoted}`;
  if (/^[\w@()[\].-]+(?:\/[\w@()[\].-]+)*\.(?:tsx?|mjs|cjs|sh|sql|md)$/.test(quoted)) return files.some((file) => file === quoted || file.endsWith(`/${quoted}`)) ? null : `no file ${quoted}`;
  if (/^(?:conversations|threads|email|linkedin|grid|mia|platform)\.[a-z]+(?:-[a-z]+)*$/.test(quoted)) return strings.has(quoted) || words.has(quoted.split(".")[1]) ? null : `no job or event ${quoted}`;
  const name = quoted.replace(/\(.*\)$/, "");
  if (!/^[A-Za-z_]\w*(?:\.\w+)*$/.test(name)) return null;
  const gone = name.split(".").find((part) => part.length > 3 && /[a-z][A-Z]|_|^[A-Z]/.test(part) && !words.has(part) && !EXTERNAL.has(part));
  return gone ? `nothing is named ${gone}` : null;
}

const decisionSections = new Set([...read("docs/decisions.md").matchAll(/^#+ (.+)$|\*\*(.+?)\.?\*\*/gm)].map((m) => (m[1] ?? m[2]).trim()));
/** The section names a text quotes from docs/decisions.md: `decisions.md, "X"`, `decisions.md ("X")` and `"X" in docs/decisions.md`. */
const citedDecisions = (text: string): string[] =>
  [...text.replace(/\s*\n\s*(?:\*|\/\/)?\s*/g, " ").matchAll(/decisions\.md`?,? \(?"([^"]+)"|"([^"]+)" in `?(?:docs\/)?decisions\.md/g)].map((m) => (m[1] ?? m[2]).replace(/[.,]$/, ""));
/** A number or a code of a plan that only its writer had. */
const PLAN_CITATION = /\((?:the )?(?:[PD]\d{1,2}|[A-Z]{2,5}-\d{3})\b|\b(?:plan|section) \d+(?:\.\d+)*\b|\bspec \d+\.\d+\b|\bas in the (?:spec|plan)\b|\(spec\b|(?:^|\* |\/\/ )Step \d+: /;

describe("names in documents and comments", () => {
  it("exist in the code", () => {
    const wrong = passages.flatMap(({ file, line, text }) =>
      [...text.matchAll(/`([^`\n]+)`/g)].flatMap((m) => {
        const why = missing(m[1], file);
        return why ? [`${file}:${line + text.slice(0, m.index).split("\n").length - 1} \`${m[1]}\`: ${why}`] : [];
      }),
    );
    expect(wrong, "Write the name the code uses now. A name of another product goes in EXTERNAL.").toEqual([]);
  });

  it("tells a live name from one that is gone", () => {
    expect(["withActor", "rowsOf<T>()", "/api/people/:id", "src/shared/uuid.ts", "conversations.ai"].map((name) => missing(name))).toEqual([null, null, null, null, null]);
    expect(["withUserSession", "/api/inbox/unread-total", "src/shared/gone.ts", "threads.follow-ups"].map((name) => missing(name))).toEqual([
      "nothing is named withUserSession",
      "no route answers /api/inbox/unread-total",
      "no file src/shared/gone.ts",
      "no job or event threads.follow-ups",
    ]);
  });

  it("quote a section of docs/decisions.md that exists", () => {
    const wrong = passages.flatMap(({ file, line, text }) => citedDecisions(text).filter((name) => !decisionSections.has(name)).map((name) => `${file}:${line} "${name}"`));
    expect(wrong, "Quote a heading or a bold entry of docs/decisions.md as it reads there.").toEqual([]);
    expect(citedDecisions('See docs/decisions.md, "Gone\n * section", and "Mia" in docs/decisions.md.')).toEqual(["Gone section", "Mia"]);
  });

  it("explain themselves instead of citing a plan that is not in the repository", () => {
    const wrong = passages.filter(({ file }) => !file.endsWith(".md")).flatMap(({ file, line, text }) => (PLAN_CITATION.exec(text) ? [`${file}:${line} ${PLAN_CITATION.exec(text)?.[0]}`] : []));
    expect(wrong, "A reader cannot open this plan. Write the reason, or name the section of docs/decisions.md.").toEqual([]);
    expect(["(P4)", "the order of plan 4.3", "(spec 2.5)", "as in the spec", "(DB-012)", "Step 9: suppress"].filter((text) => !PLAN_CITATION.test(text))).toEqual([]);
    expect(["Next step 2 of the flow", "a plan with 3 prices"].filter((text) => PLAN_CITATION.test(text))).toEqual([]);
  });

  it("cover every table by its context in docs/database.md", () => {
    const text = read("docs/database.md");
    const table = text.slice(text.indexOf("## Tables by context"));
    const listed = new Set([...table.matchAll(/`(\w+)`/g)].map((m) => m[1]));
    expect([...tableCatalog().names.keys()].filter((name) => !listed.has(name)), "Add the table to its context's row in docs/database.md.").toEqual([]);
  });
});
