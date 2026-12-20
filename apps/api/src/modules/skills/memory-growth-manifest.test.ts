import { createHash } from "node:crypto";
import { prepareSkillVersion, type SkillVersionInputFile } from "@ocw/contracts";
import { expect, it } from "vitest";
import { prepareGrowthVersions } from "./growth-manifests";

it("a candidate replaces only the body, preserving exact frontmatter and sibling files, and re-runs the scanner", async () => {
  const prefix = '---\nname: weekly-summary\ndescription: "Prepare a summary."\nlicense: MIT\n---\n';
  const siblings: SkillVersionInputFile[] = [
    { path: "references/example.md", kind: "text", text: "Keep  all spaces.\n" },
    {
      path: "assets/cover.png",
      kind: "binary",
      bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]),
    },
  ];
  const old = await prepareSkillVersion(
    [{ path: "SKILL.md", kind: "text", text: `${prefix}Before.\n` }, ...siblings],
    { knownOcwTools: [] },
  );
  if (!old.ok || old.blocked) throw Error("Invalid fixture");
  const files = old.files.map((f) => ({
    path: f.path,
    kind: f.kind,
    content: f.bytes,
    sha256: createHash("sha256").update(f.bytes).digest("hex"),
    bytes: f.bytes.byteLength,
  }));
  const pair = await prepareGrowthVersions(files, old.manifestSha256, "After.\n");
  expect(pair?.baseline.manifestSha256).toBe(old.manifestSha256);
  expect(pair?.candidate.manifestSha256).not.toBe(old.manifestSha256);
  expect(pair?.candidate.files.find((f) => f.path === "SKILL.md")?.text).toBe(`${prefix}After.\n`);
  for (const s of siblings)
    expect(pair?.candidate.files.find((f) => f.path === s.path)).toEqual(
      old.files.find((f) => f.path === s.path),
    );
  expect(await prepareGrowthVersions(files, old.manifestSha256, "Before.\n")).toBeNull();
  expect(await prepareGrowthVersions(files, old.manifestSha256, "!`date`")).toBeNull();
  expect(await prepareGrowthVersions(files.slice(0, 2), old.manifestSha256, "After.")).toBeNull();
  expect(
    await prepareGrowthVersions(
      files.map((f, i) => (i === 1 ? { ...f, sha256: "0".repeat(64) } : f)),
      old.manifestSha256,
      "After.",
    ),
  ).toBeNull();
});
