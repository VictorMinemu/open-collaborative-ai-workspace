import type { DiffFile } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { parsePatch, permittedFiles, splitRows } from "./patch-rows";

const file: DiffFile = { path: "src/test.ts", status: "modified", additions: 2, deletions: 1 };
const header = "diff --git a/src/test.ts b/src/test.ts\n--- a/src/test.ts\n+++ b/src/test.ts\n";
const replacement = `${header}@@ -10,3 +20,4 @@ code\n before\n--- a/text-inside\n+++ b/text-inside\n+next\n after\n`;

describe("hunk rows", () => {
  it("classifies content before metadata and increments both independent line counters", () => {
    expect(parsePatch(replacement, [file])[0]?.lines).toEqual([
      { kind: "hunk", text: "@@ -10,3 +20,4 @@ code" },
      { kind: "ctx", text: "before", oldNo: 10, newNo: 20 },
      { kind: "del", text: "-- a/text-inside", oldNo: 11 },
      { kind: "add", text: "++ b/text-inside", newNo: 21 },
      { kind: "add", text: "next", newNo: 22 },
      { kind: "ctx", text: "after", oldNo: 12, newNo: 23 },
    ]);
  });

  it("pairs adjacent runs inside one hunk and leaves missing cells truly empty", () => {
    const lines = parsePatch(replacement, [file])[0]!.lines;
    const before = structuredClone(lines);
    expect(splitRows(lines).map((row) => [row.left?.oldNo, row.right?.newNo])).toEqual([
      [undefined, undefined],
      [10, 20],
      [11, 21],
      [undefined, 22],
      [12, 23],
    ]);
    expect(lines).toEqual(before);
  });

  it("keeps deletions separate from additions in the next hunk, file or after context", () => {
    const source =
      header +
      "@@ -2,2 +1,0 @@\n-a\n-b\n@@ -8,0 +7 @@\n+c\n" +
      "diff --git a/other b/other\n@@ -1,2 +1,2 @@\n-x\n \n+y\n";
    const [first, second] = parsePatch(source, [
      { ...file, additions: 1, deletions: 2 },
      { ...file, path: "other", additions: 1 },
    ]);
    expect(splitRows(first!.lines).map((row) => [row.left?.oldNo, row.right?.newNo])).toEqual([
      [undefined, undefined],
      [2, undefined],
      [3, undefined],
      [undefined, undefined],
      [undefined, 7],
    ]);
    expect(splitRows(second!.lines).map((row) => [row.left?.oldNo, row.right?.newNo])).toEqual([
      [undefined, undefined],
      [1, undefined],
      [2, 1],
      [undefined, 2],
    ]);
  });
});

describe("authorized file mapping", () => {
  const renamed = {
    ...file,
    status: "renamed" as const,
    oldPath: "old name",
    path: "café notes",
    additions: 1,
  };
  it("maps both names of an octal UTF-8 rename including spaces", () => {
    const body =
      'diff --git "a/old name" "b/caf\\303\\251 notes"\nsimilarity index 60%\nrename from old name\nrename to "caf\\303\\251 notes"\n--- a/old name\t\n+++ b/café notes\t\n@@ -1 +1 @@\n-before\n+after\n';
    expect(parsePatch(body, [renamed])).toMatchObject([
      { path: renamed.path, lines: [{ kind: "hunk" }, { kind: "del" }, { kind: "add" }] },
    ]);
    expect(parsePatch(body.replace("rename from old name", "rename from someone else"), [renamed])).toEqual(
      [],
    );
    expect(parsePatch(body, [{ ...renamed, oldPath: "different" }])).toEqual([]);
  });
  it("retains an exact rename without inventing hunk text", () => {
    const patch =
      "diff --git a/old name b/café notes\nsimilarity index 100%\nrename from old name\nrename to café notes\n";
    expect(parsePatch(patch, [{ ...renamed, additions: 0, deletions: 0 }])).toMatchObject([
      { path: renamed.path, lines: [], kind: "metadata" },
    ]);
  });
  it("handles deletions, missing final newlines and binary markers independently", () => {
    const gone = { ...file, status: "deleted" as const, additions: 0 };
    const patch =
      "diff --git a/src/test.ts b/src/test.ts\ndeleted file mode 100644\n--- a/src/test.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-last\n\\ No newline at end of file\n";
    expect(parsePatch(patch, [gone])[0]?.lines.at(-1)).toMatchObject({
      kind: "del",
      oldNo: 1,
      noNewline: true,
    });
    expect(parsePatch(patch, [file])).toEqual([]);
    const binary = { ...file, status: "untracked" as const, additions: 0, deletions: 0 };
    const bytes =
      "diff --git a/src/test.ts b/src/test.ts\nnew file mode 100644\nBinary files /dev/null and b/src/test.ts differ\n";
    expect(parsePatch(bytes, [binary])).toMatchObject([{ kind: "binary", lines: [] }]);
    expect(parsePatch(bytes.replace("and b/src/test.ts", "and b/other"), [binary])).toEqual([]);
  });
  it("does not let ambiguous or malformed headers authorize a destination", () => {
    expect(
      permittedFiles([file, { ...file, path: "../escape" }, { ...file, path: "root", oldPath: "/absolute" }]),
    ).toEqual([file]);
    expect(permittedFiles([file, file])).toEqual([]);
    for (const variant of [
      replacement.replace("a/src/test.ts", "a/other"),
      replacement.replace("--- a/src/test.ts", "--- a/other"),
      replacement.replace("+++ b/src/test.ts", "+++ b/other"),
      replacement.replace("+++ b/src/test.ts", "+++ /dev/null"),
      replacement.replace("+++ b/src/test.ts", "+++ b/src/test.ts\n+++ b/src/test.ts"),
      replacement.replace("--- a/src/test.ts", "rename from other\n--- a/src/test.ts"),
      replacement.replace("a/src/test.ts b/", "a/src/test.ts b/other b/"),
      replacement.replace("a/src/test.ts", '"a/\\057src/test.ts"'),
      replacement.repeat(2),
    ])
      expect(parsePatch(variant, [file])).toEqual([]);
    expect(parsePatch(replacement, [])).toEqual([]);
    expect(parsePatch(replacement, [file, file])).toEqual([]);
    expect(parsePatch(replacement, [{ ...file, additions: 1 }])).toEqual([]);
  });
  it("rejects malformed ranges, cut hunks and extra lines, retaining other complete files", () => {
    for (const edit of [
      "@@ -x +1 @@",
      "@@ -1 +1 @@",
      "@@ -0,3 +2,4 @@",
      "@@ -2,3 +2,999999999999999999 @@",
      "@@ -1,0 +1,0 @@",
    ]) {
      expect(parsePatch(replacement.replace("@@ -10,3 +20,4 @@ code", edit), [file])).toEqual([]);
    }
    for (const body of ["-lost\n", " unexpected\n", "@@ -2 +2 @@\n-a\n+b\n"])
      expect(parsePatch(`${replacement}${body}`, [file])).toEqual([]);
    const incomplete = replacement.replaceAll(file.path, "other").split("+next")[0]!;
    expect(
      parsePatch(`${replacement}${incomplete}`, [file, { ...file, path: "other" }]).map((row) => row.path),
    ).toEqual([file.path]);
  });
  it("keeps long lines as text and associates an addition only with the adjacent deletion run", () => {
    const long = "a".repeat(52_000);
    const text = `${header}@@ -1,3 +1,2 @@\n-a\n-b\n+c\n-d\n+${long}\n`;
    const rows = splitRows(parsePatch(text, [{ ...file, deletions: 3 }])[0]!.lines);
    expect(rows.map(({ left, right }) => [left?.oldNo, right?.newNo])).toEqual([
      [undefined, undefined],
      [1, 1],
      [2, undefined],
      [3, 2],
    ]);
    expect(rows.at(-1)?.right?.text).toBe(long);
  });
});
