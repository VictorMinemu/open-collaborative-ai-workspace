import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { privateFolderEvidence } from "./folder-evidence";

describe("private folder evidence", () => {
  it("uses fresh names under the private fixture and refuses links, collisions and unrelated directories", () => {
    const fixture = mkdtempSync(join(tmpdir(), "ocw-evidence-"));
    const environment = join(fixture, ".env");
    writeFileSync(environment, "SYNTHETIC=1\n", { mode: 0o600, flag: "wx" });
    const captures = join(fixture, "captures");
    mkdirSync(captures, { mode: 0o700 });
    const args = [environment, captures, "archive-preview", 390] as const;
    expect(privateFolderEvidence(...args)).toHaveLength(2);
    const other = mkdtempSync(join(tmpdir(), "ocw-unrelated-"));
    expect(() => privateFolderEvidence(environment, other, "archive-preview", 390)).toThrow();
    const link = join(fixture, "linked");
    symlinkSync(captures, link, "dir");
    expect(() => privateFolderEvidence(environment, link, "archive-preview", 390)).toThrow();
    expect(() => privateFolderEvidence(environment, captures, "not-a-stem", 390)).toThrow();
    writeFileSync(join(captures, "0736-archive-preview-390-dark.png"), "held", { mode: 0o600, flag: "wx" });
    expect(() => privateFolderEvidence(...args)).toThrow();
    symlinkSync(join(fixture, "missing"), join(captures, "0736-review-conflict-390.png"), "file");
    expect(() => privateFolderEvidence(environment, captures, "review-conflict", 390)).toThrow();
  });
});
