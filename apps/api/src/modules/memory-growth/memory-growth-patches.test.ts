import { expect, it } from "vitest";
import { entryAnchors, type GrowthTarget } from "./anchors";
import { compileGrowthPatches, planJournal } from "./patches";

const content = `# Memory\r\n\r\n${"Unedited ".repeat(30)}\r\n- Color: gray\r\n- Retire\r\n* Untouched 🧭\r\n`;
const target: GrowthTarget = {
  id: "t1",
  fileId: "file",
  scopeId: "scope",
  path: "MEMORY.md",
  kind: "main",
  version: 5,
  content,
  entries: entryAnchors(content, 5),
};
const add = { op: "add", target: "t1", text: "Original line", sources: ["s1"] };
const correct = { op: "correct", entry: "e1", text: "Color: grey", sources: ["s1"] };
const retire = { op: "retire", entry: "e2", sources: ["s1"] };
const run = (operations: unknown[], subject = target) =>
  compileGrowthPatches({ targets: [subject], operations, sources: ["s1"] });
it("edits the bound lines exactly and preserves the rest of the Markdown byte for byte", () => {
  const result = run([add, correct, retire]);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.changes).toHaveLength(1);
  expect(result.changes[0]?.content).toBe(
    `${content.replace("gray", "grey").replace("- Retire\r\n", "")}- Original line\r\n`,
  );
  expect(result.changes[0]?.removedBytes).toBe(11);
});
it("rejects invalid handles, overlap, a moved anchor, path substitution, a same-value correction and unsafe text", () => {
  for (const operations of [
    [{ ...correct, entry: "e404" }],
    [{ ...add, sources: ["s3"] }],
    [add, add],
    [correct, correct],
    [retire, { ...correct, entry: "e2" }],
    [{ ...correct, text: "Color: gray" }],
    [{ ...correct, text: "🌀".repeat(600) }],
    [{ ...correct, text: "\u200b" }],
    [{ ...add, text: "[private](../other.md)" }],
    [{ ...add, text: "first\n- second" }],
    [{ ...add, text: "-----BEGIN PRIVATE KEY-----" }],
    [{ ...add, path: "PROFILE.md" }],
    [{ ...add, target: "t90" }],
    [{ ...add, text: "<script>bad</script>" }],
  ]) {
    expect(run(operations).ok).toBe(false);
  }
  for (const changed of [
    { version: 6 },
    { content: `moved\n${content}` },
    { kind: "person" as const },
    { path: "profile.md" },
    { path: "weekly-log.md" },
  ])
    expect(run([correct], { ...target, ...changed }).ok).toBe(false);
  expect(
    entryAnchors("# Header\n\n```\n- code\n```\n- [x] item\n- Parent\n  - child\n- Plain\n", 1).map(
      (e) => e.text,
    ),
  ).toEqual(["Plain"]);
});
it("refuses a full rewrite or extra text beyond the batch budget", () => {
  const tiny = "- short\n";
  const small = { ...target, content: tiny, entries: entryAnchors(tiny, 5) };
  expect(run([{ ...correct, text: "other" }], small)).toMatchObject({ ok: false, reason: "limit" });
  expect(
    run(Array.from({ length: 9 }, (_, i) => ({ ...add, text: `${i}${"a".repeat(2047)}` }))),
  ).toMatchObject({ ok: false, reason: "limit" });
});
it("keeps one heading per ISO week and plans lossless rotation", () => {
  const day = new Date("2027-01-01T02:00:00Z");
  const first = planJournal("", day, "Saved the preference.");
  const second = planJournal(first.content, new Date("2027-01-02T02:00:00Z"), "Added the project.");
  expect(second.content.match(/## 2026-W53/gu)).toHaveLength(1);
  expect(second.content).toContain("2027-01-02");
  expect(() => planJournal("", new Date("invalid"), "Do not write")).toThrow();
  expect(() => planJournal("", day, "# extra heading\ninvalid")).toThrow();
  const full = "a".repeat(262144);
  expect(planJournal(full, day, "Rotated.").archive?.content).toBe(full);
});
