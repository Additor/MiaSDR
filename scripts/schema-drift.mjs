#!/usr/bin/env node
/**
 * Fails when the schema files say something the migrations do not: a changed table with no migration passes every test on a
 * column nothing reads, and never reaches production. It works on a copy of drizzle/, so the tree stays as it is, and needs
 * no database.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Inside the project, because drizzle-kit reads `--out` as a path relative to it.
const cache = path.join(root, "node_modules", ".cache");
mkdirSync(cache, { recursive: true });
const copy = mkdtempSync(path.join(cache, "schema-drift-"));
let code = 1;
try {
  cpSync(path.join(root, "drizzle"), copy, { recursive: true });
  const before = new Set(readdirSync(copy));
  const args = ["exec", "drizzle-kit", "generate", "--dialect", "postgresql", "--schema", "./src/platform/db/schema.ts", "--out", `./${path.relative(root, copy)}`, "--name", "drift_check"];
  // No terminal: drizzle-kit asks whether a new column is a renamed one, and must not wait for an answer.
  const run = spawnSync("pnpm", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const added = readdirSync(copy).filter((name) => !before.has(name));
  // It has ended with 0 without comparing anything, so only its own "nothing to migrate" counts as a pass.
  if (run.status === 0 && added.length === 0 && run.stdout.includes("No schema changes")) {
    console.log("The schema matches the migrations.");
    code = 0;
  } else {
    if (added.length === 0) console.error(`${run.stdout}${run.stderr}`.trim());
    for (const name of added) console.error(readFileSync(path.join(copy, name), "utf8"));
    console.error("\nThe schema and the migrations differ. Run `pnpm exec drizzle-kit generate --name <what_changed>` and keep the new file in drizzle/.");
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
process.exit(code);
