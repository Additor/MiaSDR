#!/usr/bin/env node
/**
 * `pnpm verify`: types, lint, schema drift and every test, the integration tests included, in one command with nothing to set up. It
 * starts a throwaway Postgres in Docker, gives each test shard its own migrated database, runs the parts side by side,
 * prints the output of a part that failed and removes the container. Exit code 0 means all of it ran and passed.
 *
 * It leaves out the build, the browser specs and the image check: `scripts/ci-local.sh` runs those too.
 *
 *   pnpm verify                 everything
 *   pnpm verify src/contexts/grid   types, lint, schema drift and the tests under that path
 */
import { spawn, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const filters = process.argv.slice(2).filter((arg) => arg !== "--");
// Vitest runs what the other filters match and says nothing about one that matches no file, so a typo would leave tests out.
const testFiles = readdirSync(path.join(root, "src"), { recursive: true }).filter((file) => /\.(test|spec)\.tsx?$/.test(file)).map((file) => path.join(root, "src", file));
for (const filter of filters) {
  if (filter.startsWith("-")) {
    console.error(`verify: takes paths only, not ${filter}. For Vitest's own flags run \`pnpm test:unit\`, or \`pnpm test\` with TEST_DATABASE_URL set.`);
    process.exit(1);
  }
  if (!testFiles.some((file) => file.includes(filter))) {
    console.error(`verify: no test file matches ${filter}. Give a path or a part of one, such as src/contexts/grid.`);
    process.exit(1);
  }
}
const container = `miasdr-verify-${process.pid}`;
/** Each shard runs WORKERS test files at a time. The tests wait on Postgres more than they compute, so the shards may outnumber the cores. */
const WORKERS = 3;
const shards = filters.length > 0 ? 1 : Math.max(1, Math.min(6, Math.floor(os.availableParallelism() / 2)));

const children = new Set();
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });
function cleanUp() {
  for (const child of children) child.kill();
  docker("rm", "-f", container);
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    cleanUp();
    process.exit(1);
  });
}

/** Runs a command and keeps its output, so parts that run side by side do not mix their lines. */
function part(name, command, args, env = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(command, args, { cwd: root, env: { ...process.env, ...env } });
    children.add(child);
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => (output += error.message));
    child.on("close", (code) => {
      children.delete(child);
      const ok = code === 0;
      console.log(`${ok ? "pass" : "FAIL"}  ${name} (${Math.round((Date.now() - started) / 1000)} s)`);
      resolve({ name, ok, output });
    });
  });
}

/** Starts Postgres and returns one migrated database URL per shard. The data is thrown away, so nothing waits for the disk. */
async function databases() {
  const run = docker("run", "-d", "--rm", "--name", container, "-e", "POSTGRES_PASSWORD=test", "-p", "127.0.0.1::5432", "postgres:17",
    "-c", "max_connections=400", "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off");
  if (run.status !== 0) throw new Error(`Docker could not start Postgres: ${(run.stderr || run.error?.message || "").trim()}`);
  // Over TCP: while the image initializes, a temporary server answers on the unix socket alone and then stops.
  const deadline = Date.now() + 60_000;
  while (docker("exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres").status !== 0) {
    if (Date.now() > deadline) throw new Error("Postgres did not start within a minute.");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const port = docker("port", container, "5432/tcp").stdout.trim().split("\n")[0].split(":").at(-1);
  return Promise.all(
    Array.from({ length: shards }, async (_, i) => {
      const name = `verify_${i + 1}`;
      const created = docker("exec", container, "createdb", "-U", "postgres", name);
      if (created.status !== 0) throw new Error(created.stderr);
      const url = `postgres://postgres:test@127.0.0.1:${port}/${name}`;
      const migrated = await part(`migrate ${name}`, "node", ["scripts/migrate.mjs"], { DATABASE_URL: url, DATABASE_SSL: "disable" });
      if (!migrated.ok) throw new Error(migrated.output);
      return url;
    }),
  );
}

let failed = [];
try {
  const urls = await databases();
  const results = await Promise.all([
    part("typecheck", "pnpm", ["typecheck"]),
    part("lint", "pnpm", ["lint"]),
    part("schema drift", "node", ["scripts/schema-drift.mjs"]),
    ...urls.map((url, i) =>
      part(`tests ${i + 1}/${shards}`, "pnpm", ["exec", "vitest", "run", `--maxWorkers=${WORKERS}`, ...(shards > 1 ? [`--shard=${i + 1}/${shards}`] : []), ...filters], { TEST_DATABASE_URL: url }),
    ),
  ]);
  failed = results.filter((r) => !r.ok);
  for (const { name, output } of failed) console.log(`\n=== ${name} ===\n${output.trim()}`);
  // The counts, so a run that found fewer tests than you expect shows it.
  const passed = results.flatMap(({ output }) => [...stripVTControlCharacters(output).matchAll(/^\s*Tests\s.*?(\d+) passed/gm)].map((m) => Number(m[1])));
  if (passed.length > 0) console.log(`\n${passed.reduce((sum, n) => sum + n, 0)} tests passed`);
  console.log(failed.length === 0 ? "\nverify: everything passed" : `\nverify: ${failed.map((r) => r.name).join(", ")} failed`);
} catch (error) {
  failed = [error];
  console.error(`verify: ${error.message}`);
} finally {
  cleanUp();
}
process.exit(failed.length === 0 ? 0 : 1);
