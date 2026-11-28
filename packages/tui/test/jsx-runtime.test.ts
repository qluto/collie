import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Bun applies only the tsconfig of the directory it was STARTED in, so
 * `"jsx": "react"` is invisible to `collie tui` / `collie new` run from
 * anywhere else (a herdr popup inherits the calling pane's cwd). Those files
 * then compile to the automatic runtime, and production React — which the CLI
 * selects — has no jsxDEV: the TUI died on its first render. The per-file
 * pragma is honoured regardless of cwd, so every .tsx must carry it.
 */
const PRAGMA = "/** @jsxRuntime classic */";

function tsxFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return tsxFiles(p);
    return e.name.endsWith(".tsx") ? [p] : [];
  });
}

describe("classic JSX runtime outside the repo", () => {
  const root = path.resolve(import.meta.dir, "..", "..");
  const files = ["tui", "cli", "core"].flatMap((pkg) => {
    const src = path.join(root, pkg, "src");
    return fs.existsSync(src) ? tsxFiles(src) : [];
  });

  test("there are tsx sources to check", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const file of files) {
    test(`${path.relative(root, file)} starts with the pragma`, () => {
      expect(fs.readFileSync(file, "utf8").split("\n", 1)[0]).toBe(PRAGMA);
    });
  }
});
