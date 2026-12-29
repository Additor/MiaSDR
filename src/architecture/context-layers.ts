import { readdirSync, statSync } from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "..");

/** Context layers, lowest first. A context may import any context in an earlier entry, never one in its own entry or a later one. */
export const LAYERS: readonly (readonly string[])[] = [
  ["identity"],
  ["tenancy"],
  ["agent-access"],
  ["integrations"],
  ["ai"],
  ["brain"],
  ["people"],
  ["outreach"],
  ["conversations"],
  ["deals", "grid", "analytics"],
  ["mia"],
];

export const layerOf = (context: string): number => LAYERS.findIndex((layer) => layer.includes(context));

/** Source files under `dir`, tests, test kits and `__tests__` folders (test fixtures) left out. */
export function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== "__tests__") sourceFiles(full, out);
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !/-test-kit\.ts$/.test(name)) out.push(full);
  }
  return out;
}

/** Every module specifier a file names: static and dynamic imports, re-exports and `require`. */
export function specifiers(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g)) found.push(match[1]);
  return found;
}

/** The specifier as a path under src (`contexts/deals/...`), or null for a package. */
export function target(file: string, specifier: string): string | null {
  if (specifier.startsWith("@/")) return specifier.slice(2);
  if (!specifier.startsWith(".")) return null;
  return path.relative(SRC, path.resolve(path.dirname(file), specifier)).split(path.sep).join("/");
}
