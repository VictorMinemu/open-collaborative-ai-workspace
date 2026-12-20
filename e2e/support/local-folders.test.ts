import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { folderCaptureList, folderCaptureName, folderCaptureSafe } from "./local-folders";

describe("local folder evidence", () => {
  it("matches all UI-SPEC stems at both widths and with both color schemes", () => {
    const source = readFileSync(
      new URL("../../.planning/phases/07.36-local-folders/07.36-UI-SPEC.md", import.meta.url),
      "utf8",
    );
    const rows = source.split("\n").filter((s) => /^\| F[1-6] \|/.test(s));
    const documented = (col: number) =>
      rows.flatMap((row) => [...row.split("|")[col]!.matchAll(/`([a-z-]+)`/g)].map((match) => match[1]));
    expect(folderCaptureList.desktop).toEqual(documented(2));
    expect(folderCaptureList.web).toEqual(documented(3));
    const names = Object.values(folderCaptureList)
      .flat()
      .flatMap((stem) =>
        [390, 1440].flatMap((width) => [false, true].map((dark) => folderCaptureName(stem, width, dark))),
      );
    expect(names).toHaveLength(48);
    expect(new Set(names).size).toBe(48);
    expect(names).toContain("0736-review-on-origin-390-dark.png");
    expect(names).toContain("0736-recovery-copy-1440.png");
    expect(() => folderCaptureName("grant-review", 600, false)).toThrow();
    expect(() => folderCaptureName("../other", 390, false)).toThrow();
  });
  it("refuses private locations, sensitive strings or unknown activation contexts before a capture", () => {
    expect(folderCaptureSafe("Project files · 3 files\nSelect review notes.\nnotes/welcome.txt")).toBe(true);
    for (const unsafe of [
      "/Users/casey/private",
      "/private/tmp/fixture",
      "/home/sam",
      "\\\\host\\private",
      "C:\\dev\\project",
      "Bearer " + "a".repeat(32),
      ["sk", "ant", "test"].join("-") + "a".repeat(32),
      "-----BEGIN PRIVATE KEY-----",
      "/run/ocw/work",
      "/work/private",
      "/mnt/synthetic/volume",
      "target=/srv/synthetic",
      "/unknown/captured",
      "location=C:\\Synthetic\\folder",
      "Basic " + "b".repeat(20),
      "access_token=" + "b".repeat(20),
      "api-key: " + "g".repeat(20),
      "file%3A%2F%2F%2Fprivate%2Ftmp",
      "path=%2FUsers%2Ftest",
      "~/Desktop/sample",
      "file:///place",
    ]) {
      expect(folderCaptureSafe("Project files\n" + unsafe)).toBe(false);
    }
  });
});
