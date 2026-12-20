import { expect, it } from "vitest";
import { PortableManifest } from "./portable-manifest";

const categories = ["memory", "files", "tasks", "skills"];
const entries = [
  "memory/000001.md",
  "files/000002.txt",
  "tasks/000003.json",
  "skills/000004/references/notes.md",
].map((path, i) => ({
  path,
  category: categories[i],
  localId: String(i + 1).padStart(6, "0"),
  revision: 2,
  bytes: 12,
  sha256: "f".repeat(64),
}));
const manifest = {
  version: 1,
  encoding: "UTF-8",
  cutoff: "2026-12-12T00:00:00Z",
  categories,
  entries,
  excluded: [],
  totals: { entries: 4, bytes: 48 },
};
it("independently describes eligible files and accepts an empty inventory", () => {
  expect(PortableManifest.parse(manifest)).toEqual(manifest);
  expect(
    PortableManifest.safeParse({ ...manifest, entries: [], totals: { entries: 0, bytes: 0 } }).success,
  ).toBe(true);
  for (const patch of [
    { sha256: "f".repeat(64) },
    { entries: [...entries, ...entries], totals: { entries: 8, bytes: 96 } },
    { totals: { entries: 4, bytes: 47 } },
    { categories: ["skills"] },
  ])
    expect(PortableManifest.safeParse({ ...manifest, ...patch }).success).toBe(false);
});
it("rejects path confusion, colliding skill assets and uninspectable file types", () => {
  for (const path of [
    "manifest.json",
    "skills/000004/../private",
    "skills/000004/A\\B",
    "skills/000004/.hidden",
    "skills/000004/a\u202eb",
    "C:/private",
    "/files/000004.txt",
    "skills/000004/report.exe",
    "skills/000004/NUL.txt",
    "skills/000004/final.",
  ]) {
    expect(
      PortableManifest.safeParse({ ...manifest, entries: [...entries.slice(0, 3), { ...entries[3], path }] })
        .success,
      path,
    ).toBe(false);
  }
  expect(
    PortableManifest.safeParse({
      ...manifest,
      entries: [...entries, { ...entries[3], path: "skills/000004/references/NOTES.md" }],
      totals: { entries: 5, bytes: 60 },
    }).success,
  ).toBe(false);
});
