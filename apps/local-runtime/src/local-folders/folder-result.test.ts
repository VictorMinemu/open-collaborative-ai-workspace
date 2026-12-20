import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalJson, compareFolderFiles, type FolderManifest, FolderResultIndex } from "@ocw/contracts";
import { expect, it } from "vitest";
import { buildFolderResult, decodeFolderResult } from "./result.js";
import { stageFixture } from "./stage-fixture.js";
import { stopFolderGeneration } from "./stop.js";

async function setup(git = false) {
  const f = await stageFixture(git);
  const { grant, stages } = f;
  await stages.materialize(grant);
  const root = await stages.verifiedTree(grant.generation);
  const g = { ...grant.generation, phase: "execution" as const, sessionId: randomUUID() };
  const stopId = randomUUID();
  const closure = {
    generation: g,
    stageId: grant.stageId,
    revision: grant.revision,
    baseline: grant.baseline,
    stopId,
  };
  const relay = {
    linkId: randomUUID(),
    current: () => true,
    request: async (path: string) => (path.endsWith("/grant") ? closure : { ok: true }),
  };
  const stop = () =>
    stopFolderGeneration(
      stages,
      relay,
      { generation: g, action: "stop", stopId, operationId: stopId },
      async () => true,
    );
  return { ...f, root, g, closure, stop };
}
it.each([false, true])(
  "seals a resumable result after Stop from exact bytes and explicit eligible removals (Git %s)",
  async (git) => {
    const f = await setup(git);
    await expect(buildFolderResult(f.stages, f.closure)).rejects.toThrow();
    await rename(join(f.root, "readme.md"), join(f.vault, "gone"));
    await writeFile(join(f.root, "docs/notes.md"), "Next note.");
    await mkdir(join(f.root, "safe"));
    await writeFile(join(f.root, "safe/created.txt"), "New.");
    await f.stop();
    const saved = await buildFolderResult(f.stages, f.closure);
    if (!saved) throw Error("Missing image");
    const index = FolderResultIndex.parse(saved.index);
    expect(index.base).toEqual(f.image.manifest);
    expect(index.result.baseline).toBe(f.image.baseline);
    expect(index.result.changes.map((c) => c.kind)).toEqual(["edited", "removed", "added"]);
    expect(saved.files.map((x) => [x.path, x.bytes.toString()])).toEqual([
      ["docs/notes.md", "Next note."],
      ["safe/created.txt", "New."],
    ]);
    expect((await decodeFolderResult(saved.image, f.image.baseline)).index).toEqual(index);
    await expect(decodeFolderResult(saved.image, "0".repeat(64))).rejects.toThrow();
    await expect(decodeFolderResult(saved.image.subarray(0, -1), f.image.baseline)).rejects.toThrow();
    const corrupt = Buffer.from(saved.image);
    corrupt[corrupt.length - 23] = corrupt[corrupt.length - 23]! ^ 1;
    await expect(decodeFolderResult(corrupt, f.image.baseline)).rejects.toThrow();
    await writeFile(join(f.root, "docs/notes.md"), "late");
    const again = await buildFolderResult(f.stages, f.closure);
    expect(again?.image).toEqual(saved.image);
  },
  45000,
);
it("pairs a unique exact rename and reports mode-only changes independently of a revision label", async () => {
  const f = await setup(true);
  await rename(join(f.root, "docs/notes.md"), join(f.root, "notes.md"));
  await chmod(join(f.root, "readme.md"), 0o600);
  await f.stop();
  const saved = await buildFolderResult(f.stages, f.closure);
  expect(saved?.index.result.changes).toMatchObject([
    { kind: "renamed", before: { path: "docs/notes.md" }, after: { path: "notes.md" } },
    { kind: "mode", before: { mode: 0o700 }, after: { mode: 0o600 } },
  ]);
  expect(compareFolderFiles(f.image.manifest, { ...f.image.manifest, commit: "e".repeat(40) })).toEqual([]);
});
it("seals a complete no-change tree and distinguishes ambiguous duplicates from renames", async () => {
  const f = await setup();
  await f.stop();
  const result = await buildFolderResult(f.stages, f.closure);
  expect(result?.index.result.changes).toEqual([]);
  expect(result?.files).toEqual([]);
  const original = f.image.manifest.files[0]!;
  const manifest = (paths: string[]): FolderManifest => ({
    version: 1,
    complete: true,
    files: paths.map((path) => ({ ...original, path })),
  });
  expect(compareFolderFiles(manifest(["a", "b"]), manifest(["c", "d"])).map((c) => c.kind)).toEqual([
    "removed",
    "removed",
    "added",
    "added",
  ]);
  expect(compareFolderFiles(manifest(["a", "b"]), manifest(["b", "c"])).map((c) => c.kind)).toEqual([
    "removed",
    "added",
  ]);
});
it("rejects fabricated removals, untrusted result data, incomplete scans, case collisions and extra or missing bytes", async () => {
  const f = await setup();
  await writeFile(join(f.root, "new.txt"), "Added");
  await f.stop();
  const result = await buildFolderResult(f.stages, f.closure);
  if (!result) throw Error("Missing image");
  const { index, image } = result;
  const forged = { ...index, result: { ...index.result, changes: [] } };
  expect(FolderResultIndex.safeParse(forged).success).toBe(false);
  const header = Buffer.from(canonicalJson(forged)),
    size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  const zip = image.subarray(4 + image.readUInt32BE(0));
  await expect(decodeFolderResult(Buffer.concat([size, header, zip]), f.image.baseline)).rejects.toThrow();
  await expect(decodeFolderResult(Buffer.concat([image, Buffer.of(0)]), f.image.baseline)).rejects.toThrow();
  const m = f.image.manifest;
  for (const bad of [
    { ...m, complete: false },
    { ...m, files: [...m.files, { ...m.files[1], path: "Readme.md" }] },
  ])
    expect(FolderResultIndex.safeParse({ ...index, base: bad }).success).toBe(false);
});
it.each(["symlink", "hardlink", "binary", "protected", "unsafe mode"])(
  "refuses a stopped %s without mistaking it for removal",
  async (kind) => {
    const f = await setup();
    const path = join(f.root, "readme.md");
    if (kind === "symlink") await symlink(path, join(f.root, "extra"));
    if (kind === "hardlink") await link(path, join(f.root, "extra"));
    if (kind === "binary") await writeFile(path, Buffer.of(0, 2));
    if (kind === "protected") await writeFile(join(f.root, ".env"), "not allowed");
    if (kind === "unsafe mode") await chmod(path, 0o666);
    await f.stop();
    await expect(buildFolderResult(f.stages, f.closure)).rejects.toThrow();
    expect(await readFile(path)).toBeDefined();
  },
);
