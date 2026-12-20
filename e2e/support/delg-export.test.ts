import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import type { PersonalExportCategory as Category } from "../../packages/contracts/src/personal-export";
import { type ArchiveExpectation, verifyPortableArchive } from "./delg-export";
import { type ZipArchiveEntry, zipArchive } from "./zip-fixtures";

const cutoff = "2026-12-12T12:00:00.000Z";
const categories: Category[] = ["files", "memory", "skills", "tasks"];
const digest = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const sources = [
  { category: "files" as const, name: "files/000001.txt", revision: 3, data: "Winter reading list." },
  { category: "memory" as const, name: "memory/000002.md", revision: 2, data: "# Winter recipes\n" },
  {
    category: "skills" as const,
    name: "skills/000003/SKILL.md",
    revision: 1,
    data: "Write short reminders.",
  },
  {
    category: "tasks" as const,
    name: "tasks/000004.json",
    revision: 1,
    data: JSON.stringify({
      type: "task",
      state: "done",
      startedAt: cutoff,
      updatedAt: cutoff,
      finishedAt: cutoff,
    }),
  },
];
const issue = "Excluded private item";
function fixture(empty = false) {
  const items = empty ? [] : sources;
  const entries = items.map((s, index) => ({
    category: s.category,
    localId: String(index + 1).padStart(6, "0"),
    revision: s.revision,
    path: s.name,
    bytes: Buffer.byteLength(s.data),
    sha256: digest(s.data),
  }));
  const excluded = [{ reason: "sensitive" as const, count: 1 }];
  const manifest = {
    version: 1,
    encoding: "UTF-8",
    cutoff,
    categories,
    entries,
    excluded,
    totals: { entries: entries.length, bytes: entries.reduce((n, e) => n + e.bytes, 0) },
  };
  const pending: ZipArchiveEntry[] = [
    ...items.map(({ name, data }) => ({ name, data })),
    { name: "manifest.json", data: JSON.stringify(manifest) },
  ].sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  const build = (modify: (all: ZipArchiveEntry[]) => void = () => {}) => {
    const files = pending.map((e) => ({ ...e, method: 0 as const, unixMode: 0o100644 }));
    modify(files);
    return zipArchive(files);
  };
  const expected: ArchiveExpectation = {
    categories,
    cutoff,
    excluded,
    forbidden: [issue],
    entries: items.map(({ category, data, revision, name }) => ({
      category,
      revision,
      content: data,
      ...(category === "skills" ? { skillPath: name.slice(14) } : {}),
    })),
  };
  return { manifest, expected, build };
}
function check(bytes: Buffer, expected: ArchiveExpectation) {
  return verifyPortableArchive(bytes, { ...expected, sha256: digest(bytes), bytes: bytes.length });
}
it("independently reads every stored file in byte order including a valid empty selection", () => {
  for (const empty of [false, true]) {
    const { build, expected, manifest } = fixture(empty);
    expect(check(build(), expected)).toEqual(manifest.totals);
  }
});
it("rejects a false manifest, non-regular entry, same-size corruption, missing data, stale source or unaccounted bytes", () => {
  const { build, expected, manifest } = fixture();
  const original = build();
  const bad = Buffer.from(original);
  bad[bad.indexOf("Winter reading")] = 0;
  const edits = [
    bad,
    original.subarray(1),
    Buffer.concat([original, Buffer.from("extra")]),
    build((files) => {
      files.splice(0, 1);
    }),
    build((files) => {
      files.unshift({ ...(files[0] as ZipArchiveEntry) });
    }),
    build((files) => {
      const first = files[0];
      if (first) first.data = "Winter meeting list.";
    }),
    build((files) => {
      const first = files[0];
      if (first) first.unixMode = 0o120777;
    }),
    build((files) => {
      const first = files[0];
      if (first) first.name = "../notes.txt";
    }),
    build((files) => files.reverse()),
    ...[
      { ...manifest, account: issue },
      { ...manifest, entries: manifest.entries.slice(1) },
      { ...manifest, totals: { bytes: 0, entries: 4 } },
      { ...manifest, entries: manifest.entries.map((e) => ({ ...e, revision: e.revision + 1 })) },
    ].map((value) =>
      build((files) => {
        const current = files.find((f) => f.name === "manifest.json");
        if (current) current.data = JSON.stringify(value);
      }),
    ),
  ];
  for (const altered of edits)
    expect(() => check(altered, expected)).toThrow("Portable archive verification failed");
  expect(() =>
    verifyPortableArchive(original, { ...expected, bytes: original.length, sha256: "0".repeat(64) }),
  ).toThrow();
  expect(() => check(original, { ...expected, excluded: [] })).toThrow();
  expect(() => check(original, { ...expected, entries: expected.entries.slice(1) })).toThrow();
  expect(() => check(original, { ...expected, forbidden: ["reading list"] })).toThrow();
  expect(() => check(original, { ...expected, cutoff: "2026-12-12T12:00:01.000Z" })).toThrow();
});
