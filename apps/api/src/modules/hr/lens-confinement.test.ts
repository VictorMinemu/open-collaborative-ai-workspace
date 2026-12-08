import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 07.19-06 (PD-08, T-07.19-06-02; ADR-0054): the HR lens widens the HR row policies to a whole tenant, so exactly one
 * function sets it (`withHrLens` in `hr/access.ts`, after the resolver allowed `hr.manage` in the same transaction).
 * This walks the API's source (tests excluded) and fails if the setting's name appears anywhere else, comments
 * included. Semgrep's `ocw.hr-lens-outside-access` holds the same line across every app and package.
 */

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// Built from parts so this file never contains the name it looks for.
const NEEDLE = ["app", "hr_lens"].join(".");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") out.push(...sourceFiles(path));
    } else if (/\.(ts|tsx|mts|cts)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

describe("the HR lens is set in one place", () => {
  it("only modules/hr/access.ts names the HR lens setting", () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(100);
    const naming = files
      .filter((f) => readFileSync(f, "utf8").includes(NEEDLE))
      .map((f) => relative(SRC, f).split("\\").join("/"));
    expect(naming).toEqual(["modules/hr/access.ts"]);
  });

  it("access.ts sets it only inside withHrLens, after the hr.manage decision", () => {
    const source = readFileSync(join(SRC, "modules", "hr", "access.ts"), "utf8");
    const start = source.indexOf("export async function withHrLens");
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("\n}\n", start);
    const body = source.slice(start, end);
    const setters = source.split(`set_config('${NEEDLE}'`).length - 1;
    expect(setters).toBeGreaterThan(0);
    expect(body.split(`set_config('${NEEDLE}'`).length - 1).toBe(setters);
    expect(body.indexOf('"hr.manage"')).toBeGreaterThan(-1);
    expect(body.indexOf('"hr.manage"')).toBeLessThan(body.indexOf(`set_config('${NEEDLE}'`));
  });
});
