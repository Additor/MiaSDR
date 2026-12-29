import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LAYERS } from "./context-layers";

/** docs/feature-map.md names every page and every browser spec, and names nothing that is gone. The layer lists in the docs match `LAYERS`. */

const ROOT = path.resolve(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

const rows = read("docs/feature-map.md")
  .split("\n## ")[0]
  .split("\n")
  .filter((line) => line.startsWith("| "))
  .slice(1)
  .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
const quoted = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const pages = rows.flatMap((row) => quoted(row[1]));
const specs = rows.flatMap((row) => row[3].split(",").map((s) => s.trim()).filter(Boolean));

function pageFolders(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return pageFolders(full);
    return name === "page.tsx" ? [path.relative(path.join(ROOT, "src/app"), dir).split(path.sep).join("/")] : [];
  });
}

describe("the feature map", () => {
  it("has rows with four cells", () => {
    expect(rows.length).toBeGreaterThan(15);
    for (const row of rows) expect(row, row[0]).toHaveLength(4);
  });

  it("names every page, itself or the page it opens from", () => {
    const parentOf = (page: string) => page.replace(/\/\[[^\]]+\]$/, "");
    const missing = ["(app)", "(auth)"].flatMap((group) => pageFolders(path.join(ROOT, "src/app", group))).filter((page) => !pages.includes(page) && !pages.includes(parentOf(page)));
    expect(missing, "Add the page or the spec to its feature in docs/feature-map.md.").toEqual([]);
  });

  it("names every browser spec", () => {
    const files = (readdirSync(path.join(ROOT, "e2e"), { recursive: true }) as string[]).filter((name) => !name.startsWith(".run") && /\.(spec|test)\.tsx?$/.test(name));
    const unrun = files.filter((name) => !/^\d{2}-[^/]*\.spec\.ts$/.test(name));
    expect(unrun, "Playwright runs only e2e/NN-name.spec.ts. Give the spec the next free number, and add that to its feature in docs/feature-map.md.").toEqual([]);
    const numbers = files.map((name) => name.slice(0, 2));
    expect([...new Set(specs)].sort(), "Give each spec in e2e/ its number in the row of its feature in docs/feature-map.md, and drop a number whose spec is gone.").toEqual(numbers.sort());
  });

  it("names only paths that exist", () => {
    const useCases = rows.flatMap((row) => quoted(row[2])).map((file) => `src/contexts/${file}`);
    expect([...pages.map((page) => `src/app/${page}`), ...useCases].filter((file) => !existsSync(path.join(ROOT, file))), "The file moved or is gone. Name its new path in docs/feature-map.md, or drop it.").toEqual([]);
  });
});

describe("the context layers in the docs", () => {
  const last = LAYERS.slice(0, -2).flat().join(", ");
  const top = LAYERS.slice(-2);

  it.each(["CONTRIBUTING.md", "docs/decisions.md"])("%s lists them as the code does", (file) => {
    expect(read(file)).toContain(`${last}, then ${top[0].slice(0, -1).join(", ")} and ${top[0].at(-1)}, then ${top[1].join(", ")}`);
  });
});
