import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sameId } from "./access";

/**
 * 07.21 review IN-01: one `sameId` (in `access.ts`) and one `inert` (in `inert.ts`) for the whole HR module. Divergent
 * copies are how CR-03 and WR-01 happened, so a new copy fails here.
 */

const here = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(here)
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
  .map((f) => ({ file: f, text: readFileSync(join(here, f), "utf8") }));

describe("one helper per rule (IN-01)", () => {
  it("sameId is declared only in access.ts", () => {
    const declares = sources.filter((s) => /\b(const|function)\s+sameId\b/.test(s.text)).map((s) => s.file);
    expect(declares).toEqual(["access.ts"]);
  });

  it("inert is declared only in inert.ts", () => {
    const declares = sources.filter((s) => /\b(const|function)\s+inert\b/.test(s.text)).map((s) => s.file);
    expect(declares).toEqual(["inert.ts"]);
  });

  it("sameId compares ids case-insensitively; null or empty never matches", () => {
    expect(sameId("0197A1B2-0000-7000-8000-00000000000A", "0197a1b2-0000-7000-8000-00000000000a")).toBe(true);
    expect(sameId(null, null)).toBe(false);
    expect(sameId("", "")).toBe(false);
  });
});
